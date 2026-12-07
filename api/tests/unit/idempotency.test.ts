import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { fingerprintRequest, idempotency, IDEMPOTENCY_KEY_PATTERN, InMemoryIdempotencyStore, type IdempotencyReplay } from '../../src/lib/idempotency';

/** A replay loader over a fake resource table (stands in for the RLS-scoped read). */
function fakeReplay(resources: Map<string, unknown> = new Map([['created-once', { id: 'created-once' }]])): IdempotencyReplay {
  return {
    resourceIdOf: (body) => {
      const id = (body as { id?: unknown } | null)?.id;
      return typeof id === 'string' ? id : undefined;
    },
    load: async (_req, id) => resources.get(id),
  };
}
import { AppError } from '../../src/lib/errors';

function fakeRes(): Response {
  const res = {
    statusCode: 200,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      (res as unknown as { lastBody: unknown }).lastBody = body;
      return res;
    },
  } as unknown as Response;
  return res;
}

function fakeReq(overrides: Partial<Request> = {}): Request {
  return {
    method: 'POST',
    baseUrl: '/v1/example',
    path: '/',
    route: { path: '/' },
    body: { a: 1 },
    auth: { accountId: 'acct-1', accessToken: 'token' },
    header: () => undefined,
    ...overrides,
  } as unknown as Request;
}

describe('idempotency middleware', () => {
  it('passes through untouched when no Idempotency-Key header is present', async () => {
    const store = new InMemoryIdempotencyStore();
    const middleware = idempotency(store, fakeReplay());
    let called = false;
    const next: NextFunction = () => {
      called = true;
    };
    await middleware(fakeReq({ header: () => undefined } as never), fakeRes(), next);
    expect(called).toBe(true);
  });

  it('replays the stored response for a retried request with the same key and body', async () => {
    const store = new InMemoryIdempotencyStore();
    await store.set('acct-1::POST /v1/example/::key-1', {
      requestFingerprint: fingerprintRequest({ a: 1 }),
      status: 201,
      resourceId: 'created-once',
    });
    const middleware = idempotency(store, fakeReplay());
    const res = fakeRes();
    const next = () => {
      throw new Error('handler should not run on replay');
    };
    await middleware(
      fakeReq({ header: (n: string) => (n.toLowerCase() === 'idempotency-key' ? 'key-1' : undefined) } as never),
      res,
      next,
    );
    expect(res.statusCode).toBe(201);
    expect((res as unknown as { lastBody: unknown }).lastBody).toEqual({ id: 'created-once' });
  });

  it('rejects reuse of the same key with a different request body as CONFLICT', async () => {
    const store = new InMemoryIdempotencyStore();
    await store.set('acct-1::POST /v1/example/::key-1', {
      requestFingerprint: fingerprintRequest({ a: 999 }),
      status: 201,
      resourceId: 'created-once',
    });
    const middleware = idempotency(store, fakeReplay());
    let captured: unknown;
    const next = (err?: unknown) => {
      captured = err;
    };
    await middleware(
      fakeReq({ header: (n: string) => (n.toLowerCase() === 'idempotency-key' ? 'key-1' : undefined) } as never),
      fakeRes(),
      next,
    );
    expect(captured).toBeInstanceOf(AppError);
    expect((captured as AppError).code).toBe('CONFLICT');
    expect((captured as AppError).details?.reason).toBe('idempotency_key_reused');
  });
});

/** A response that can emit 'finish'/'close' (the middleware releases its in-flight key then). */
function eventRes(): Response & { emit(event: string): boolean } {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      (res as unknown as { lastBody: unknown }).lastBody = body;
      return res;
    },
  });
  return res as unknown as Response & { emit(event: string): boolean };
}

const withKey = (key: string) => fakeReq({ header: (n: string) => (n.toLowerCase() === 'idempotency-key' ? key : undefined) } as never);

describe('idempotency middleware — first caller POST /v1/profiles', () => {
  it('stores a 2xx result for replay', async () => {
    const store = new InMemoryIdempotencyStore();
    const middleware = idempotency(store, fakeReplay());
    const res = eventRes();
    await middleware(withKey('k-ok'), res, () => undefined);
    res.status(201).json({ id: 'p1' });
    res.emit('finish');
    expect(await store.get('acct-1::POST /v1/example/::k-ok')).toEqual({ requestFingerprint: fingerprintRequest({ a: 1 }), status: 201, resourceId: 'p1' });
  });

  it('does not store a refused (4xx) result, so the same key can be retried', async () => {
    const store = new InMemoryIdempotencyStore();
    const middleware = idempotency(store, fakeReplay());
    const res = eventRes();
    await middleware(withKey('k-403'), res, () => undefined);
    res.status(403).json({ error: { code: 'FORBIDDEN' } });
    res.emit('finish');
    expect(await store.get('acct-1::POST /v1/example/::k-403')).toBeUndefined();
    let ranAgain = false;
    await middleware(withKey('k-403'), eventRes(), () => {
      ranAgain = true;
    });
    expect(ranAgain).toBe(true);
  });

  it('refuses a second request with the same key while the first is running (409), and allows it once the first ends', async () => {
    const middleware = idempotency(new InMemoryIdempotencyStore(), fakeReplay());
    const first = eventRes();
    await middleware(withKey('k-busy'), first, () => undefined);
    let captured: unknown;
    await middleware(withKey('k-busy'), eventRes(), (err?: unknown) => {
      captured = err;
    });
    expect(captured).toBeInstanceOf(AppError);
    expect((captured as AppError).code).toBe('CONFLICT');
    expect((captured as AppError).details?.reason).toBe('idempotency_request_in_progress');
    first.emit('close'); // e.g. the client went away; nothing was stored
    let ran = false;
    await middleware(withKey('k-busy'), eventRes(), (err?: unknown) => {
      ran = err === undefined;
    });
    expect(ran).toBe(true);
  });
});

describe('D-018: bounded store, no personal data, validated key', () => {
  const ok = () => undefined;

  it('stores only fingerprint, status and resource id — never the response body', async () => {
    const store = new InMemoryIdempotencyStore();
    const middleware = idempotency(store, fakeReplay());
    const res = eventRes();
    await middleware(withKey('k-pii'), res, ok);
    res.status(201).json({ id: 'child-1', display_name: 'Little Yusuf', date_of_birth: '2019-01-01' });
    const record = await store.get('acct-1::POST /v1/example/::k-pii');
    expect(record).toEqual({ requestFingerprint: fingerprintRequest({ a: 1 }), status: 201, resourceId: 'child-1' });
    expect(JSON.stringify(record)).not.toMatch(/Yusuf|2019-01-01/);
  });

  it('a replay serves the resource as it is now, and 409 idempotency_resource_gone once it is deleted', async () => {
    const resources = new Map<string, unknown>([['child-1', { id: 'child-1', display_name: 'Renamed' }]]);
    const store = new InMemoryIdempotencyStore();
    await store.set('acct-1::POST /v1/example/::k-gone', { requestFingerprint: fingerprintRequest({ a: 1 }), status: 201, resourceId: 'child-1' });
    const middleware = idempotency(store, fakeReplay(resources));
    const live = fakeRes();
    await middleware(withKey('k-gone'), live, () => {
      throw new Error('handler should not run on replay');
    });
    expect(live.statusCode).toBe(201);
    expect((live as unknown as { lastBody: unknown }).lastBody).toEqual({ id: 'child-1', display_name: 'Renamed' });

    resources.delete('child-1');
    let captured: unknown;
    const gone = fakeRes();
    await middleware(withKey('k-gone'), gone, (err?: unknown) => {
      captured = err;
    });
    expect(captured).toBeInstanceOf(AppError);
    expect((captured as AppError).code).toBe('CONFLICT');
    expect((captured as AppError).details?.reason).toBe('idempotency_resource_gone');
    expect((gone as unknown as { lastBody?: unknown }).lastBody).toBeUndefined();
  });

  it('a loader error goes to the error handler, not a replay', async () => {
    const store = new InMemoryIdempotencyStore();
    await store.set('acct-1::POST /v1/example/::k-err', { requestFingerprint: fingerprintRequest({ a: 1 }), status: 201, resourceId: 'x' });
    const boom = new Error('db down');
    const middleware = idempotency(store, { resourceIdOf: () => undefined, load: async () => Promise.reject(boom) });
    let captured: unknown;
    await middleware(withKey('k-err'), fakeRes(), (err?: unknown) => {
      captured = err;
    });
    expect(captured).toBe(boom);
  });

  it('forgets a record after the 24 h TTL', async () => {
    let clock = 1_000_000;
    const store = new InMemoryIdempotencyStore({ now: () => clock });
    const record = { requestFingerprint: 'f', status: 201, resourceId: 'r' };
    await store.set('k', record);
    clock += 24 * 60 * 60 * 1000 - 1;
    expect(await store.get('k')).toEqual(record);
    clock += 1;
    expect(await store.get('k')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('evicts the least recently used record past the size cap (default 10 000)', async () => {
    const store = new InMemoryIdempotencyStore({ maxEntries: 3 });
    const rec = (id: string) => ({ requestFingerprint: 'f', status: 201, resourceId: id });
    await store.set('a', rec('a'));
    await store.set('b', rec('b'));
    await store.set('c', rec('c'));
    await store.get('a'); // a is now the most recently used
    await store.set('d', rec('d'));
    expect(store.size).toBe(3);
    expect(await store.get('b')).toBeUndefined();
    expect(await store.get('a')).toEqual(rec('a'));
    expect(await store.get('c')).toEqual(rec('c'));
    expect(await store.get('d')).toEqual(rec('d'));

    const big = new InMemoryIdempotencyStore();
    for (let i = 0; i < 10_050; i += 1) await big.set(`k${i}`, rec(String(i)));
    expect(big.size).toBe(10_000);
    expect(await big.get('k0')).toBeUndefined();
    expect(await big.get('k10049')).toBeDefined();
  });

  it.each([
    ['empty', ''],
    ['too long (256)', 'a'.repeat(256)],
    ['space', 'bad key'],
    ['dot', 'a.b'],
    ['colon (would split the composite key)', 'a::b'],
    ['non-ASCII', 'cl\u00e9'],
  ])('refuses an invalid key (%s) with 400 invalid_idempotency_key and stores nothing', async (_label, key) => {
    const store = new InMemoryIdempotencyStore();
    const middleware = idempotency(store, fakeReplay());
    let captured: unknown;
    await middleware(withKey(key), fakeRes(), (err?: unknown) => {
      captured = err;
    });
    expect(captured).toBeInstanceOf(AppError);
    expect((captured as AppError).code).toBe('VALIDATION_ERROR');
    expect((captured as AppError).details?.reason).toBe('invalid_idempotency_key');
    expect(JSON.stringify((captured as AppError).details)).not.toContain(key.length > 0 ? key : '\u0000');
    expect(store.size).toBe(0);
  });

  it('accepts 255 characters and the mobile app key format profile-<base36>-<random>', () => {
    expect(IDEMPOTENCY_KEY_PATTERN.test('a'.repeat(255))).toBe(true);
    // Same expression as mobile/src/features/profile/AddProfileScreen.tsx newIdempotencyKey().
    for (let i = 0; i < 200; i += 1) {
      const key = `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
      expect(IDEMPOTENCY_KEY_PATTERN.test(key), key).toBe(true);
    }
    expect(IDEMPOTENCY_KEY_PATTERN.test(`add-profile-${'0123abcd-0000-4000-8000-000000000000'}`)).toBe(true);
  });
});

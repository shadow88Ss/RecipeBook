import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { fingerprintRequest, idempotency, InMemoryIdempotencyStore } from '../../src/lib/idempotency';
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
    const middleware = idempotency(store);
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
      body: { id: 'created-once' },
    });
    const middleware = idempotency(store);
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
      body: { id: 'created-once' },
    });
    const middleware = idempotency(store);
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
    const middleware = idempotency(store);
    const res = eventRes();
    await middleware(withKey('k-ok'), res, () => undefined);
    res.status(201).json({ id: 'p1' });
    res.emit('finish');
    expect(await store.get('acct-1::POST /v1/example/::k-ok')).toEqual({ requestFingerprint: fingerprintRequest({ a: 1 }), status: 201, body: { id: 'p1' } });
  });

  it('does not store a refused (4xx) result, so the same key can be retried', async () => {
    const store = new InMemoryIdempotencyStore();
    const middleware = idempotency(store);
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
    const middleware = idempotency(new InMemoryIdempotencyStore());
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

// Layer 4A §12 — reusable idempotency foundation.
//
// Infrastructure, opted into per route. First caller: POST /v1/profiles
// ("Add a profile"). No route requires the header.
// A future write endpoint that needs retry-safety opts in by adding the
// `idempotency(store, replay)` middleware to its route, where `replay` names
// the created resource's id and re-reads it as the caller.
//
// This is deliberately a different mechanism from ImportJob's own
// idempotency_key/canonical_url/content_fingerprint model (30_API.md §7):
// that is *domain* idempotency (never create two Recipes for the same
// import), keyed on durable business fields. This module is *transport*
// idempotency (never double-apply the same HTTP write if a client retries
// after a dropped response), keyed on a client-supplied opaque header. A
// future import endpoint may reasonably use both, for different purposes.

import type { NextFunction, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { AppError } from './errors';

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

/** 1-255 characters of [A-Za-z0-9_-]. Anything else is 400
 * `invalid_idempotency_key` (D-018: an unbounded header let a client grow the
 * store without limit). */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,255}$/;

/** What is remembered for a completed request. Deliberately no response body
 * and no personal data (D-018): a replay re-reads the resource through the
 * caller's own RLS-scoped path, so a deleted resource is never served from
 * the store. */
export interface IdempotencyRecord {
  requestFingerprint: string;
  status: number;
  resourceId: string;
}

export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyRecord | undefined>;
  set(key: string, record: IdempotencyRecord): Promise<void>;
}

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_MAX_ENTRIES = 10_000;

export interface InMemoryIdempotencyStoreOptions {
  /** Records older than this are forgotten (default 24 h). */
  ttlMs?: number;
  /** Least recently used records are evicted past this count (default 10 000). */
  maxEntries?: number;
  /** Clock in milliseconds, for tests. */
  now?: () => number;
}

/** Reference implementation for one API instance (DEV). Bounded by a 24 h TTL
 * and an LRU cap. A deployment behind more than one process/instance needs a
 * shared durable store (e.g. a dedicated table) — swapping the store is the
 * only change required, because routes depend only on IdempotencyStore. */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, { record: IdempotencyRecord; storedAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: InMemoryIdempotencyStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? IDEMPOTENCY_TTL_MS;
    this.maxEntries = options.maxEntries ?? IDEMPOTENCY_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.records.size;
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    const entry = this.records.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.storedAt >= this.ttlMs) {
      this.records.delete(key);
      return undefined;
    }
    // A Map keeps insertion order: re-inserting marks the entry most recently used.
    this.records.delete(key);
    this.records.set(key, entry);
    return entry.record;
  }

  async set(key: string, record: IdempotencyRecord): Promise<void> {
    this.records.delete(key);
    this.records.set(key, { record, storedAt: this.now() });
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next();
      if (oldest.done) break;
      this.records.delete(oldest.value);
    }
  }
}

/** How a route takes part in idempotency: which resource a 2xx response
 * created, and how to read it again for a replay. */
export interface IdempotencyReplay {
  /** The id of the resource in a successful response body (stored instead of the body). */
  resourceIdOf(body: unknown): string | undefined;
  /** Re-read the resource as the caller (RLS-scoped). Return `undefined` when it
   * no longer exists or the caller can no longer see it. */
  load(req: Request, resourceId: string): Promise<unknown>;
}

export function fingerprintRequest(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');
}

function compositeKey(accountId: string, route: string, idempotencyKey: string): string {
  return `${accountId}::${route}::${idempotencyKey}`;
}

/**
 * Must be mounted after the auth middleware (it requires `req.auth`) and
 * after body parsing/validation (it fingerprints the parsed body).
 * Idempotency is scoped per (Account, route, key) — one Account can never
 * collide with, inspect, or replay another Account's idempotency record.
 */
export function idempotency(store: IdempotencyStore, replay: IdempotencyReplay) {
  /** Keys whose first request is still running (this process). A second
   * request with the same key while the first is in flight is refused with
   * 409 instead of running the write twice. */
  const inFlight = new Set<string>();

  return async function idempotencyMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    const headerValue = req.header(IDEMPOTENCY_KEY_HEADER);
    if (headerValue === undefined) {
      next();
      return;
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(headerValue)) {
      // The rejected value is not echoed back (it may be arbitrarily long).
      next(AppError.validation('Idempotency-Key must be 1-255 characters of A-Z, a-z, 0-9, "_" or "-".', { reason: 'invalid_idempotency_key' }));
      return;
    }
    if (!req.auth) {
      next(AppError.unauthenticated());
      return;
    }

    const key = compositeKey(req.auth.accountId, `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`, headerValue);
    const fingerprint = fingerprintRequest(req.body);

    try {
      const existing = await store.get(key);
      if (existing) {
        if (existing.requestFingerprint !== fingerprint) {
          next(
            AppError.conflict('This Idempotency-Key was already used with a different request body.', {
              idempotencyKey: headerValue,
              reason: 'idempotency_key_reused',
            }),
          );
          return;
        }
        const current = await replay.load(req, existing.resourceId);
        if (current === undefined) {
          next(
            AppError.conflict('The resource created with this Idempotency-Key no longer exists.', {
              idempotencyKey: headerValue,
              reason: 'idempotency_resource_gone',
            }),
          );
          return;
        }
        res.status(existing.status).json(current);
        return;
      }
    } catch (err) {
      next(err);
      return;
    }

    if (inFlight.has(key)) {
      next(AppError.conflict('A request with this Idempotency-Key is still being processed.', { idempotencyKey: headerValue, reason: 'idempotency_request_in_progress' }));
      return;
    }
    inFlight.add(key);
    const release = () => {
      inFlight.delete(key);
    };
    res.once('finish', release);
    res.once('close', release);

    // Only a successful (2xx) result is stored and replayed. A refused
    // request (e.g. 403 reauthentication_required, 422) changed nothing, so
    // the client may retry it with the same key once the cause is fixed.
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const resourceId = replay.resourceIdOf(body);
        if (resourceId !== undefined) {
          void store.set(key, { requestFingerprint: fingerprint, status: res.statusCode, resourceId });
        }
      }
      return originalJson(body);
    }) as Response['json'];

    next();
  };
}

// Layer 12A §16 — safe error mapping.
//
// Every failure from the API client becomes an ApiError with a `kind`. Screens
// show a translated message for the kind (and the request id for support);
// server messages, stack traces and SQL are never shown or logged.

export type ApiErrorKind =
  | 'validation' // 400
  | 'unauthenticated' // 401, or no session
  | 'forbidden' // 403
  | 'not_found' // 404
  | 'conflict' // 409
  | 'unprocessable' // 422 (UNPROCESSABLE: understood, but the server will not do it as asked)
  | 'rate_limited' // 429
  | 'unavailable' // 503
  | 'server' // 500 and anything else unexpected from the server
  | 'timeout'
  | 'offline'
  | 'invalid_response'; // the body did not match the documented contract

export interface ValidationIssue {
  path: string;
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | null;
  readonly code: string | null;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;
  readonly issues: ValidationIssue[];
  /** `details.reason` when it is a short machine token (e.g. "reauthentication_required"); never server wording. */
  readonly reason: string | null;

  constructor(
    kind: ApiErrorKind,
    init: { status?: number | null; code?: string | null; requestId?: string | null; retryAfterSeconds?: number | null; issues?: ValidationIssue[]; reason?: string | null } = {},
  ) {
    // The message is the kind only: nothing from the server body is kept as text.
    super(`api_error:${kind}`);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.requestId = init.requestId ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
    this.issues = init.issues ?? [];
    this.reason = init.reason ?? null;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function kindForStatus(status: number): ApiErrorKind {
  switch (status) {
    case 400:
      return 'validation';
    case 401:
      return 'unauthenticated';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 422:
      return 'unprocessable';
    case 429:
      return 'rate_limited';
    case 503:
      return 'unavailable';
    default:
      return 'server';
  }
}

const REASON_TOKEN = /^[a-z][a-z0-9_]{0,63}$/;

/** Keeps `details.reason` only when it is a machine token; anything else (text, objects) is dropped. */
export function parseReason(details: unknown): string | null {
  const reason = details && typeof details === 'object' ? (details as { reason?: unknown }).reason : undefined;
  return typeof reason === 'string' && REASON_TOKEN.test(reason) ? reason : null;
}

/** Whether a retry (by the user or the query layer) could plausibly succeed. */
export function isRetryable(error: unknown): boolean {
  if (!isApiError(error)) return false;
  return error.kind === 'offline' || error.kind === 'timeout' || error.kind === 'server' || error.kind === 'unavailable' || error.kind === 'rate_limited';
}

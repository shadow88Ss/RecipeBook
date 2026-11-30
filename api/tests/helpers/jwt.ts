import jwt from 'jsonwebtoken';

export const TEST_JWT_SECRET = 'test-only-jwt-secret-not-a-real-credential';

export interface SignOptions {
  aud?: string;
  expiresInSeconds?: number;
  secret?: string;
  /** Supabase `amr` sign-in timestamp (unix seconds). Omit for no `amr`. */
  authenticatedAtSeconds?: number;
}

export function signTestToken(accountId: string, opts: SignOptions = {}): string {
  const { aud = 'authenticated', expiresInSeconds = 3600, secret = TEST_JWT_SECRET, authenticatedAtSeconds } = opts;
  const nowSeconds = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      sub: accountId,
      aud,
      role: 'authenticated',
      iat: nowSeconds,
      exp: nowSeconds + expiresInSeconds,
      ...(authenticatedAtSeconds !== undefined ? { amr: [{ method: 'password', timestamp: authenticatedAtSeconds }] } : {}),
    },
    secret,
    { algorithm: 'HS256' },
  );
}

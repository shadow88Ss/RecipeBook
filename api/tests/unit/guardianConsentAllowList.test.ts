// PR #14 review fixes (2026-12-26) — security M1/L1: the guardian consent
// text version is checked against a server-side allow-list, not only its
// format; QA: a non-string version carries the same details.reason;
// security L5: PATCH /v1/profiles refuses unknown fields. No database.

import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { AppError } from '../../src/lib/errors';
import { validate } from '../../src/middleware/validate';
import { CURRENT_GUARDIAN_CONSENT_VERSION, GUARDIAN_CONSENT_VERSIONS, REQUIRED_CONSENTS } from '../../src/domain/account/account.schemas';
import { isAcceptedGuardianConsentVersion, profileCreateSchema, profilePatchSchema } from '../../src/domain/profiles/profile.schemas';
import { mapProfileCreateDbError } from '../../src/domain/profiles/profile.service';

const child = (version: unknown) => ({ kind: 'child', display_name: 'Kid', date_of_birth: '2018-06-01', guardian_consent: true, guardian_consent_version: version });

function runValidate(body: unknown): AppError | undefined {
  const next = vi.fn();
  validate({ body: profileCreateSchema })({ params: {}, query: {}, body } as unknown as Request, {} as Response, next);
  return next.mock.calls[0]?.[0] as AppError | undefined;
}

describe('GUARDIAN_CONSENT_VERSIONS allow-list', () => {
  it('is exactly the text the app shows today (mobile GUARDIAN_CONSENT_TEXT_VERSION) and sits next to REQUIRED_CONSENTS', () => {
    expect(GUARDIAN_CONSENT_VERSIONS).toEqual(['2026-12-07']);
    expect(CURRENT_GUARDIAN_CONSENT_VERSION).toBe('2026-12-07');
    expect(REQUIRED_CONSENTS.length).toBeGreaterThan(0);
  });

  it('accepts only listed versions', () => {
    expect(isAcceptedGuardianConsentVersion('2026-12-07')).toBe(true);
    for (const bad of ['2026-12-26', '2026-13-45', '2099-01-01', '0000-00-00', '2026-12-07 ', 'latest', '', 20261207, null, undefined, ['2026-12-07']]) {
      expect(isAcceptedGuardianConsentVersion(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('POST /v1/profiles body: unlisted versions are 400 invalid_guardian_consent_version with details.current_version', () => {
  it('the listed version passes and is kept as a string', () => {
    const r = profileCreateSchema.safeParse(child('2026-12-07'));
    expect(r.success && r.data.guardian_consent_version).toBe('2026-12-07');
    expect(runValidate(child('2026-12-07'))).toBeUndefined();
  });

  // Regression: before the fix any YYYY-MM-DD (incl. 2026-13-45 and unshown texts) passed.
  it.each(['2026-12-26', '2026-13-45', '2099-01-01', '1999-01-01'])('well-formed but unlisted %s', (version) => {
    const err = runValidate(child(version));
    expect(err).toBeInstanceOf(AppError);
    expect([err!.code, err!.httpStatus]).toEqual(['VALIDATION_ERROR', 400]);
    expect(err!.details).toMatchObject({ reason: 'invalid_guardian_consent_version', current_version: '2026-12-07' });
    expect((err!.details as { issues: Array<{ path: string }> }).issues.map((i) => i.path)).toEqual(['guardian_consent_version']);
  });

  // Regression (QA, PR #14): a non-string used to give a 400 with no details.reason.
  it.each([[20261207], [null], [true], [['2026-12-07']], [{ v: '2026-12-07' }]])('non-string %j', (version) => {
    const err = runValidate(child(version));
    expect(err!.details).toMatchObject({ reason: 'invalid_guardian_consent_version', current_version: '2026-12-07' });
  });

  it('the details never echo the value that was sent', () => {
    const err = runValidate(child('2026-12-26'));
    expect(JSON.stringify(err!.details)).not.toContain('2026-12-26');
  });

  it('a database refusal of the version maps to the same details', () => {
    const mapped = mapProfileCreateDbError(Object.assign(new Error('invalid_guardian_consent_version'), { code: '22023' })) as AppError;
    expect(mapped.details).toEqual({ reason: 'invalid_guardian_consent_version', current_version: '2026-12-07' });
  });
});

describe('PATCH /v1/profiles/:id body is strict (security L5)', () => {
  it('refuses is_child, account_id and any other unknown key', () => {
    for (const extra of [{ is_child: true }, { account_id: '11111111-1111-4111-8111-111111111111' }, { created_at: '2020-01-01' }]) {
      const r = profilePatchSchema.safeParse({ display_name: 'X', ...extra });
      expect(r.success, JSON.stringify(extra)).toBe(false);
      expect(!r.success && r.error.issues[0]?.code).toBe('unrecognized_keys');
    }
  });

  it('still accepts the two editable fields', () => {
    expect(profilePatchSchema.safeParse({ display_name: 'X' }).success).toBe(true);
    expect(profilePatchSchema.safeParse({ date_of_birth: null }).success).toBe(true);
  });
});

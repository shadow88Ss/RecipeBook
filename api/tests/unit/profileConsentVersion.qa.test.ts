// QA (2026-12-26) — D-022 guardian consent text version and D-021 unchanged
// birth date: request-schema edge cases and database-error mapping that the
// author's tests did not cover. No database.

import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors';
import { CONSENT_VERSION_RE, profileCreateSchema } from '../../src/domain/profiles/profile.schemas';
import { mapProfileCreateDbError, sameDate } from '../../src/domain/profiles/profile.service';

const DOB = '2018-06-01';
const child = (extra: Record<string, unknown> = {}) => ({ kind: 'child', display_name: 'Kid', date_of_birth: DOB, guardian_consent: true, ...extra });
const reasons = (body: unknown) => {
  const r = profileCreateSchema.safeParse(body);
  if (r.success) return [];
  return r.error.issues.map((i) => (i as { params?: { reason?: string } }).params?.reason ?? i.code);
};

describe('D-022: guardian_consent_version on POST /v1/profiles (schema)', () => {
  it('a child with a YYYY-MM-DD version is accepted and the version is kept as sent', () => {
    const r = profileCreateSchema.safeParse(child({ guardian_consent_version: '2026-12-07' }));
    expect(r.success).toBe(true);
    expect(r.success && r.data.guardian_consent_version).toBe('2026-12-07');
  });

  it('the version is not trimmed or normalised: padded, trailing newline, short parts and other formats are refused', () => {
    for (const bad of [' 2026-12-07', '2026-12-07 ', '2026-12-07\n', '2026-12-7', '26-12-07', '2026/12/07', '20261207', 'v2026-12-07', '']) {
      expect(reasons(child({ guardian_consent_version: bad })), JSON.stringify(bad)).toEqual(['invalid_guardian_consent_version']);
    }
  });

  it('a non-string version is refused with the D-022 reason (PR #14 fix: it used to be a bare type error)', () => {
    for (const bad of [20261207, null, true, ['2026-12-07']]) {
      expect(profileCreateSchema.safeParse(child({ guardian_consent_version: bad })).success, JSON.stringify(bad)).toBe(false);
      expect(reasons(child({ guardian_consent_version: bad })), JSON.stringify(bad)).toEqual(['invalid_guardian_consent_version']);
    }
  });

  it('a child without consent gets guardian_consent_required first, whatever the version', () => {
    expect(reasons(child({ guardian_consent: undefined, guardian_consent_version: '2026-12-07' }))).toEqual(['guardian_consent_required']);
    expect(reasons(child({ guardian_consent: undefined }))).toEqual(['guardian_consent_required']);
  });

  it('an adult may not send a version, even without guardian_consent (30_API: "must be absent")', () => {
    expect(reasons({ kind: 'adult', display_name: 'Lee', guardian_consent_version: '2026-12-07' })).toEqual(['guardian_consent_not_applicable']);
    expect(reasons({ kind: 'adult', display_name: 'Lee', guardian_consent: true })).toEqual(['guardian_consent_not_applicable']);
  });

  it('the API format is the database CHECK format (account_consent.version / guardian_authorization.consent_text_version)', () => {
    expect(CONSENT_VERSION_RE.source).toBe('^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
  });
});

describe('D-022: create_my_profile() 22023 reasons map to 400 with the same reason', () => {
  it.each(['guardian_consent_version_required', 'invalid_guardian_consent_version'])('%s', (reason) => {
    const mapped = mapProfileCreateDbError(Object.assign(new Error(reason), { code: '22023' }));
    expect(mapped).toBeInstanceOf(AppError);
    const err = mapped as AppError;
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.details).toMatchObject({ reason });
  });
});

describe('D-021: sameDate compares the stored birth date with a PATCH value', () => {
  it('a PostgREST date, a timestamp string and null', () => {
    expect(sameDate('2000-01-01')).toBe('2000-01-01');
    expect(sameDate('2000-01-01T00:00:00.000Z')).toBe('2000-01-01');
    expect(sameDate(null)).toBeNull();
  });
});

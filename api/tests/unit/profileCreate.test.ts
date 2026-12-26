// "Add a profile" (POST /v1/profiles) — request schema and the
// create_my_profile() error mapping; D-013 PATCH mapping. No database.

import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors';
import { isRealCalendarDate, profileCreateSchema, profilePatchSchema } from '../../src/domain/profiles/profile.schemas';
import { adultCutoff, dateOfBirthViolation, mapProfileCreateDbError, mapProfileUpdateDbError, ProfileService } from '../../src/domain/profiles/profile.service';
import type { ProfileRepository } from '../../src/domain/profiles/profile.repository';
import type { ScopedDbClient, ScopedDbFactory } from '../../src/lib/scopedDb';

const DOB = '2018-06-01';
const ok = (body: unknown) => profileCreateSchema.safeParse(body).success;
const issuesOf = (body: unknown) => {
  const r = profileCreateSchema.safeParse(body);
  return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
};

describe('profileCreateSchema', () => {
  it('accepts an adult with or without a date of birth, and trims the name', () => {
    expect(ok({ kind: 'adult', display_name: 'Grandma' })).toBe(true);
    expect(ok({ kind: 'adult', display_name: 'Grandma', date_of_birth: '1950-01-31' })).toBe(true);
    expect(ok({ kind: 'adult', display_name: 'Grandma', date_of_birth: null })).toBe(true);
    expect(profileCreateSchema.parse({ kind: 'adult', display_name: '  Grandma  ' }).display_name).toBe('Grandma');
  });

  it('accepts a child with a date of birth and consent', () => {
    expect(ok({ kind: 'child', display_name: 'Yusuf', date_of_birth: DOB, guardian_consent: true, guardian_consent_version: '2026-12-26' })).toBe(true);
  });

  it('rejects a child without a date of birth or consent', () => {
    expect(issuesOf({ kind: 'child', display_name: 'Yusuf', guardian_consent: true, guardian_consent_version: '2026-12-26' })).toEqual(['date_of_birth']);
    expect(issuesOf({ kind: 'child', display_name: 'Yusuf', date_of_birth: null, guardian_consent: true, guardian_consent_version: '2026-12-26' })).toEqual(['date_of_birth']);
    expect(issuesOf({ kind: 'child', display_name: 'Yusuf', date_of_birth: DOB })).toEqual(['guardian_consent']);
    expect(ok({ kind: 'child', display_name: 'Yusuf', date_of_birth: DOB, guardian_consent: false })).toBe(false);
  });

  it('rejects consent on an adult', () => {
    expect(issuesOf({ kind: 'adult', display_name: 'Aunt', guardian_consent: true, guardian_consent_version: '2026-12-26' })).toEqual(['guardian_consent']);
  });

  it('rejects client-set fields, unknown kinds and missing kind', () => {
    expect(ok({ kind: 'adult', display_name: 'A', is_child: false })).toBe(false);
    expect(ok({ kind: 'adult', display_name: 'A', account_id: '11111111-1111-4111-8111-111111111111' })).toBe(false);
    expect(ok({ kind: 'teen', display_name: 'A' })).toBe(false);
    expect(ok({ display_name: 'A' })).toBe(false);
  });

  it('rejects an empty, blank or 201-character name, and accepts 200', () => {
    expect(ok({ kind: 'adult', display_name: '' })).toBe(false);
    expect(ok({ kind: 'adult', display_name: '   ' })).toBe(false);
    expect(ok({ kind: 'adult', display_name: 'x'.repeat(201) })).toBe(false);
    expect(ok({ kind: 'adult', display_name: 'x'.repeat(200) })).toBe(true);
  });

  it('rejects a future, malformed or impossible date of birth', () => {
    const future = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    expect(ok({ kind: 'child', display_name: 'Y', date_of_birth: future, guardian_consent: true, guardian_consent_version: '2026-12-26' })).toBe(false);
    expect(ok({ kind: 'child', display_name: 'Y', date_of_birth: '01/06/2018', guardian_consent: true, guardian_consent_version: '2026-12-26' })).toBe(false);
    expect(ok({ kind: 'child', display_name: 'Y', date_of_birth: '2018-13-01', guardian_consent: true, guardian_consent_version: '2026-12-26' })).toBe(false);
  });
});

const dbErr = (code: string, message: string) => Object.assign(new Error(message), { code });

describe('mapProfileCreateDbError', () => {
  it('42501 → 401', () => {
    const e = mapProfileCreateDbError(dbErr('42501', 'not authenticated')) as AppError;
    expect(e).toBeInstanceOf(AppError);
    expect(e.httpStatus).toBe(401);
  });

  it('P0401 → 403 with the same reauthentication shape as the delete endpoints', () => {
    const e = mapProfileCreateDbError(dbErr('P0401', 'reauthentication_required')) as AppError;
    expect([e.httpStatus, e.code, e.message, e.details]).toEqual([403, 'FORBIDDEN', 'Please sign in again to continue.', { reason: 'reauthentication_required' }]);
  });

  it.each([
    'invalid_profile_kind',
    'invalid_display_name',
    'date_of_birth_in_future',
    'date_of_birth_required',
    'guardian_consent_required',
    'guardian_consent_not_applicable',
  ])('22023 %s → 400 with the reason', (reason) => {
    const e = mapProfileCreateDbError(dbErr('22023', reason)) as AppError;
    expect([e.httpStatus, e.code, e.details]).toEqual([400, 'VALIDATION_ERROR', { reason }]);
  });

  it.each(['child_age_out_of_range', 'adult_age_out_of_range', 'profile_limit_reached'])('P0422 %s → 422 with the reason', (reason) => {
    const e = mapProfileCreateDbError(dbErr('P0422', reason)) as AppError;
    expect([e.httpStatus, e.code, e.details]).toEqual([422, 'UNPROCESSABLE', { reason }]);
  });

  it('an unknown message is never echoed back', () => {
    const v = mapProfileCreateDbError(dbErr('22023', 'something else')) as AppError;
    expect([v.httpStatus, v.details]).toEqual([400, undefined]);
    const u = mapProfileCreateDbError(dbErr('P0422', 'something else')) as AppError;
    expect([u.httpStatus, u.details]).toEqual([422, undefined]);
  });

  it('23503 (no Account row) → safe 409 that does not leak the database message', () => {
    const e = mapProfileCreateDbError(dbErr('23503', 'insert or update on table "profile" violates foreign key constraint "profile_account_id_fkey"')) as AppError;
    expect([e.httpStatus, e.code, e.details]).toEqual([409, 'CONFLICT', { reason: 'account_not_provisioned' }]);
    expect(e.message).not.toMatch(/foreign key|profile_account_id/);
  });

  it('anything else passes through unchanged (generic 500 by the error handler)', () => {
    const raw = dbErr('XX000', 'boom');
    expect(mapProfileCreateDbError(raw)).toBe(raw);
  });
});

describe('mapProfileUpdateDbError (D-013)', () => {
  it('23514 on profile_child_requires_dob → 400 date_of_birth_required', () => {
    const e = mapProfileUpdateDbError(dbErr('23514', 'new row for relation "profile" violates check constraint "profile_child_requires_dob"')) as AppError;
    expect([e.httpStatus, e.code, e.details]).toEqual([400, 'VALIDATION_ERROR', { reason: 'date_of_birth_required' }]);
  });

  it('other check violations → generic 400; other errors pass through', () => {
    const e = mapProfileUpdateDbError(dbErr('23514', 'violates check constraint "something_else"')) as AppError;
    expect([e.httpStatus, e.details]).toEqual([400, undefined]);
    const raw = dbErr('XX000', 'boom');
    expect(mapProfileUpdateDbError(raw)).toBe(raw);
  });

  it('D-017: the date-of-birth trigger reasons map like create_my_profile (400 / 422 with details.reason)', () => {
    const cases: Array<[string, string, number]> = [
      ['22023', 'date_of_birth_in_future', 400],
      ['22023', 'date_of_birth_required', 400],
      ['P0422', 'child_age_out_of_range', 422],
      ['P0422', 'adult_age_out_of_range', 422],
    ];
    for (const [code, reason, status] of cases) {
      const e = mapProfileUpdateDbError(dbErr(code, reason)) as AppError;
      expect(e, reason).toBeInstanceOf(AppError);
      expect([e.httpStatus, e.details], reason).toEqual([status, { reason }]);
    }
    // Create-only reasons are not PATCH outcomes: passed through unchanged.
    for (const [code, reason] of [['P0422', 'profile_limit_reached'], ['22023', 'invalid_display_name']] as const) {
      const raw = dbErr(code, reason);
      expect(mapProfileUpdateDbError(raw), reason).toBe(raw);
    }
  });
});

describe('D-013 date-of-birth rule for PATCH (same as create_my_profile)', () => {
  it('adultCutoff matches Postgres date - 18 years, including 29 February', () => {
    expect(adultCutoff('2026-12-07')).toBe('2008-12-07');
    expect(adultCutoff('2028-02-29')).toBe('2010-02-28');
    expect(adultCutoff('2026-03-01')).toBe('2008-03-01');
  });

  const reasonOf = (isChild: boolean, dob: string | null, today = '2026-12-07') => {
    const e = dateOfBirthViolation(isChild, dob, today);
    return e ? [e.httpStatus, e.details?.reason] : null;
  };

  it('child: required, under 18 today, not in the future', () => {
    expect(reasonOf(true, null)).toEqual([400, 'date_of_birth_required']);
    expect(reasonOf(true, '2008-12-07')).toEqual([422, 'child_age_out_of_range']); // 18 today
    expect(reasonOf(true, '2008-12-08')).toBeNull(); // 18 tomorrow
    expect(reasonOf(true, '2026-12-07')).toBeNull(); // born today
    expect(reasonOf(true, '2026-12-08')).toEqual([400, 'date_of_birth_in_future']);
  });

  it('adult: optional, 18 or over if given, not in the future', () => {
    expect(reasonOf(false, null)).toBeNull();
    expect(reasonOf(false, '2008-12-07')).toBeNull();
    expect(reasonOf(false, '2008-12-08')).toEqual([422, 'adult_age_out_of_range']);
    expect(reasonOf(false, '2026-12-08')).toEqual([400, 'date_of_birth_in_future']);
  });
});

describe('ProfileService.createProfile', () => {
  const auth = { accountId: 'a0a0a0a0-0000-4000-8000-000000000001', accessToken: 't' };
  const row = { id: 'new-id', account_id: auth.accountId, display_name: 'Y', is_child: true, date_of_birth: DOB, created_at: '2026-12-07T00:00:00.000Z', access_scope: 'full_management' as const };

  function build(rpc: (fn: string, args: Record<string, unknown>) => Promise<unknown>) {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const client = { rpc: async (fn: string, args: Record<string, unknown>) => { calls.push({ fn, args }); return rpc(fn, args); } } as unknown as ScopedDbClient;
    const factory: ScopedDbFactory = { forUser: () => client };
    const repo = { listAccessibleProfiles: async () => [], getProfileById: async () => row } as ProfileRepository;
    return { service: new ProfileService(repo, factory), calls };
  }

  it('maps kind to p_is_child and never sends consent for an adult', async () => {
    const { service, calls } = build(async () => 'new-id');
    await service.createProfile(auth, { kind: 'child', display_name: 'Y', date_of_birth: DOB, guardian_consent: true, guardian_consent_version: '2026-12-26' });
    await service.createProfile(auth, { kind: 'adult', display_name: 'Z' });
    expect(calls).toEqual([
      { fn: 'create_my_profile', args: { p_display_name: 'Y', p_is_child: true, p_date_of_birth: DOB, p_guardian_consent: true, p_guardian_consent_version: '2026-12-26' } },
      { fn: 'create_my_profile', args: { p_display_name: 'Z', p_is_child: false, p_date_of_birth: null, p_guardian_consent: null, p_guardian_consent_version: null } },
    ]);
  });

  it('returns the DTO read back through RLS; maps database errors', async () => {
    const { service } = build(async () => 'new-id');
    expect(await service.createProfile(auth, { kind: 'child', display_name: 'Y', date_of_birth: DOB, guardian_consent: true, guardian_consent_version: '2026-12-26' })).toEqual(row);
    const failing = build(async () => {
      throw dbErr('P0422', 'profile_limit_reached');
    });
    await expect(failing.service.createProfile(auth, { kind: 'adult', display_name: 'Z' })).rejects.toMatchObject({ httpStatus: 422, details: { reason: 'profile_limit_reached' } });
  });
});

describe('D-014: impossible calendar dates are a 400 invalid_date_of_birth, never a 500', () => {
  it('isRealCalendarDate accepts real dates (incl. 29 February in a leap year) and refuses rolled-over ones', () => {
    for (const d of ['2024-02-29', '2000-02-29', '1980-12-31', '0001-01-01', '2023-04-30']) expect(isRealCalendarDate(d), d).toBe(true);
    for (const d of ['2023-02-29', '1900-02-29', '2023-02-30', '2023-04-31', '2023-13-01', '2023-00-10', '2023-01-00', '2023-01-32', '0000-01-01', '2023-1-01', 'abcd-ef-gh'])
      expect(isRealCalendarDate(d), d).toBe(false);
  });

  it('the create and patch schemas tag an impossible date with reason invalid_date_of_birth', () => {
    const create = profileCreateSchema.safeParse({ kind: 'child', display_name: 'Y', date_of_birth: '2023-02-30', guardian_consent: true, guardian_consent_version: '2026-12-26' });
    expect(create.success).toBe(false);
    expect(create.error?.issues.some((i) => ((i as { params?: { reason?: string } }).params)?.reason === 'invalid_date_of_birth')).toBe(true);
    const patch = profilePatchSchema.safeParse({ date_of_birth: '1980-02-30' });
    expect(patch.success).toBe(false);
    expect(patch.error?.issues.some((i) => ((i as { params?: { reason?: string } }).params)?.reason === 'invalid_date_of_birth')).toBe(true);
  });

  it.each(['22008', '22007'])('database %s maps to 400 invalid_date_of_birth on create and on update, without the database message', (code) => {
    const dbErr = { code, message: 'date/time field value out of range: "2023-02-30"' };
    for (const mapped of [mapProfileCreateDbError(dbErr), mapProfileUpdateDbError(dbErr)]) {
      expect(mapped).toBeInstanceOf(AppError);
      expect((mapped as AppError).httpStatus).toBe(400);
      expect((mapped as AppError).details?.reason).toBe('invalid_date_of_birth');
      expect(JSON.stringify((mapped as AppError).details) + (mapped as AppError).message).not.toContain('2023-02-30');
    }
  });
});

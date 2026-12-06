// Privacy P2 — DELETE /v1/profiles/:profile_id: request contract and the
// mapping of delete_my_profile()'s SQLSTATEs to the error envelope.
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/lib/errors';
import type { ScopedDbClient, ScopedDbFactory } from '../../src/lib/scopedDb';
import { profileDeleteSchema } from '../../src/domain/profiles/profile.schemas';
import { mapProfileDeleteDbError, ProfileService } from '../../src/domain/profiles/profile.service';
import type { ProfileRepository } from '../../src/domain/profiles/profile.repository';
import type { AuthContext } from '../../src/types/express';

const auth = { accountId: 'a0a0a0a0-0000-4000-8000-000000000001', accessToken: 't' } as unknown as AuthContext;
const PROFILE = 'b0b0b0b0-0000-4000-8000-000000000001';
const repository = {} as ProfileRepository;

function pgError(code: string) {
  return Object.assign(new Error('db'), { code });
}

function serviceWith(rpc: ScopedDbClient['rpc']) {
  const db: ScopedDbClient = { select: vi.fn(), insert: vi.fn(), update: vi.fn(), rpc, rpcRows: vi.fn() };
  const factory: ScopedDbFactory = { forUser: () => db };
  return new ProfileService(repository, factory);
}

describe('profileDeleteSchema', () => {
  it('accepts only { confirm: "DELETE" }', () => {
    expect(profileDeleteSchema.safeParse({ confirm: 'DELETE' }).success).toBe(true);
    for (const body of [{}, { confirm: 'delete' }, { confirm: 'yes' }, { confirm: 'DELETE', profile_id: PROFILE }, undefined]) {
      expect(profileDeleteSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe('mapProfileDeleteDbError', () => {
  it('maps each delete_my_profile SQLSTATE to its documented response', () => {
    expect(mapProfileDeleteDbError(pgError('P0401'))).toMatchObject({ code: 'FORBIDDEN', httpStatus: 403, details: { reason: 'reauthentication_required' } });
    expect(mapProfileDeleteDbError(pgError('P0404'))).toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 });
    expect(mapProfileDeleteDbError(pgError('P0409'))).toMatchObject({ code: 'CONFLICT', httpStatus: 409, details: { reason: 'profile_has_shared_records' } });
    expect(mapProfileDeleteDbError(pgError('P0422'))).toMatchObject({ code: 'UNPROCESSABLE', httpStatus: 422, details: { reason: 'use_account_deletion' } });
  });

  it('passes any other error through unchanged', () => {
    const other = pgError('23505');
    expect(mapProfileDeleteDbError(other)).toBe(other);
    expect(mapProfileDeleteDbError(null)).toBeNull();
  });
});

describe('ProfileService.deleteProfile', () => {
  it('calls delete_my_profile with the profile id as the caller', async () => {
    const rpc = vi.fn().mockResolvedValue(null);
    await expect(serviceWith(rpc).deleteProfile(auth, PROFILE)).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('delete_my_profile', { p_profile_id: PROFILE });
  });

  it('answers 404 when the caller has no access to the profile at all', async () => {
    const rpc = vi.fn().mockImplementation(async (fn: string) => {
      if (fn === 'delete_my_profile') throw pgError('P0404');
      return null;
    });
    await expect(serviceWith(rpc).deleteProfile(auth, PROFILE)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('answers 403 to a guardian-grant holder, whose access already reveals the profile', async () => {
    const rpc = vi.fn().mockImplementation(async (fn: string) => {
      if (fn === 'delete_my_profile') throw pgError('P0404');
      return 'full_management';
    });
    const err = await serviceWith(rpc).deleteProfile(auth, PROFILE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('does not look up access for other refusals', async () => {
    const rpc = vi.fn().mockRejectedValue(pgError('P0422'));
    await expect(serviceWith(rpc).deleteProfile(auth, PROFILE)).rejects.toMatchObject({ code: 'UNPROCESSABLE' });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('fails closed without a database factory', async () => {
    await expect(new ProfileService(repository).deleteProfile(auth, PROFILE)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});

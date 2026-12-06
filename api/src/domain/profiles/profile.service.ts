// Layer 4A — Profile domain/business logic, kept separate from the HTTP
// route handlers (Layer 4A spec §1) so it is directly unit-testable and so
// the route layer stays a thin adapter.

import { requireProfileScope } from '../../lib/authorize';
import { AppError, ErrorCode } from '../../lib/errors';
import { buildPage, decodeCursor, encodeCursor, type Page, type PaginationQuery } from '../../lib/pagination';
import type { ScopedDbFactory } from '../../lib/scopedDb';
import type { AuthContext } from '../../types/express';
import { toProfileDto } from './profile.dto';
import type { ProfileRepository, ProfileRow } from './profile.repository';
import type { AnyProfileDto, ProfilePatch } from './profile.schemas';

/** SQLSTATEs raised by delete_my_profile()
 * (supabase/migrations/20261206120000_privacy_profile_deletion.sql). */
export function mapProfileDeleteDbError(err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'P0401') {
    return new AppError(ErrorCode.FORBIDDEN, 'Please sign in again to continue.', { reason: 'reauthentication_required' });
  }
  if (code === 'P0404') return AppError.notFound('Profile not found.');
  if (code === 'P0422') {
    return AppError.unprocessable('This is the last adult profile on your account. To remove it, delete your account instead.', {
      reason: 'use_account_deletion',
    });
  }
  if (code === 'P0409') {
    return AppError.conflict('Records of this profile are used by other profiles or accounts, so it cannot be deleted automatically. Please contact support.', {
      reason: 'profile_has_shared_records',
    });
  }
  return err;
}

const PROFILE_COLUMNS = 'id, account_id, display_name, is_child, date_of_birth, created_at';

export class ProfileService {
  /** dbFactory is optional so existing Layer 4A call sites/tests that only
   * exercise the two GET endpoints are unaffected — it is required only by
   * updateProfile (Layer 4B), which throws clearly if it was omitted rather
   * than silently no-op'ing. */
  constructor(
    private readonly repository: ProfileRepository,
    private readonly dbFactory?: ScopedDbFactory,
  ) {}

  /** The accessible-profile set is small by construction (one Account's own
   * profiles plus guarded children — not an unbounded, growing collection),
   * so pagination is applied in-memory over the already RLS-filtered set
   * rather than pushed into the query. This still exercises the real,
   * reusable cursor contract end-to-end (Layer 4A spec §11) rather than
   * faking it, so a future genuinely-large list endpoint can adopt the same
   * cursor shape without a behavior change for existing clients. */
  async listAccessibleProfiles(auth: AuthContext, pagination: PaginationQuery): Promise<Page<AnyProfileDto>> {
    const rows = await this.repository.listAccessibleProfiles(auth);

    let startIndex = 0;
    if (pagination.cursor) {
      const decoded = decodeCursor(pagination.cursor);
      const cursorId = decoded?.id;
      if (typeof cursorId !== 'string') {
        throw AppError.validation('Invalid pagination cursor.');
      }
      const cursorIndex = rows.findIndex((row) => row.id === cursorId);
      if (cursorIndex === -1) {
        throw AppError.validation('Invalid pagination cursor.');
      }
      startIndex = cursorIndex + 1;
    }

    const page = rows.slice(startIndex, startIndex + pagination.limit);
    const hasMore = startIndex + pagination.limit < rows.length;
    const lastRow = page[page.length - 1];
    const nextCursor = hasMore && lastRow ? encodeCursor({ id: lastRow.id }) : null;

    return buildPage(page.map(toProfileDto), nextCursor, pagination.limit);
  }

  async getProfile(auth: AuthContext, profileId: string): Promise<AnyProfileDto> {
    const row = await this.repository.getProfileById(auth, profileId);
    if (!row) {
      // Deliberately identical whether the profile does not exist or the
      // caller simply is not authorized for it — a non-disclosing 404
      // (Layer 4A spec §15, Testing item E), never a 403 that would confirm
      // the profile's existence to an Account that has no access to it.
      throw AppError.notFound('Profile not found.');
    }
    return toProfileDto(row);
  }

  /** Layer 4B §2 — full_management only (profile_update_managed RLS policy,
   * 20260825121100_rls_account_auth_profile.sql), covering both an adult
   * editing their own profile and a guardian editing a child's. The Zod
   * schema (profile.schemas.ts) already excludes account_id/is_child from
   * `patch`; 20260825130000_profile_immutable_columns.sql freezes them at
   * the database layer too. */
  async updateProfile(auth: AuthContext, profileId: string, patch: ProfilePatch): Promise<AnyProfileDto> {
    if (!this.dbFactory) {
      throw AppError.internal();
    }
    const db = this.dbFactory.forUser(auth);
    const scope = await requireProfileScope(db, profileId, ['full_management']);

    const values: Record<string, unknown> = {};
    if (patch.display_name !== undefined) values.display_name = patch.display_name;
    if (patch.date_of_birth !== undefined) values.date_of_birth = patch.date_of_birth;

    const updated = await db.update<ProfileRow>('profile', { id: profileId }, values, PROFILE_COLUMNS);
    if (!updated) {
      // The scope check above already confirmed access; a null result here
      // means the row vanished between the check and the write (e.g.
      // deleted concurrently) — treat as not-found, not a server error.
      throw AppError.notFound('Profile not found.');
    }
    return toProfileDto({ ...updated, access_scope: scope });
  }

  /** Privacy P2 — hard delete of one Profile the caller's Account owns
   * (delete_my_profile(), SECURITY DEFINER; recent sign-in required). The
   * database decides ownership; a caller who can see the Profile through a
   * guardian grant (existence already known to them, 30_API.md §12) gets
   * 403, anyone else the non-disclosing 404. */
  async deleteProfile(auth: AuthContext, profileId: string): Promise<void> {
    if (!this.dbFactory) {
      throw AppError.internal();
    }
    const db = this.dbFactory.forUser(auth);
    try {
      await db.rpc<unknown>('delete_my_profile', { p_profile_id: profileId });
    } catch (err) {
      const mapped = mapProfileDeleteDbError(err);
      if (mapped instanceof AppError && mapped.code === ErrorCode.NOT_FOUND) {
        const scope = await db.rpc<string | null>('profile_access_scope', { target_profile_id: profileId });
        if (scope) throw AppError.forbidden('Only the account that owns this profile can delete it.');
      }
      throw mapped;
    }
  }
}

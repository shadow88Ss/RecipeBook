// Layer 4A — Profile domain/business logic, kept separate from the HTTP
// route handlers (Layer 4A spec §1) so it is directly unit-testable and so
// the route layer stays a thin adapter.

import { requireProfileScope } from '../../lib/authorize';
import { AppError, ErrorCode } from '../../lib/errors';
import { buildPage, decodeCursor, encodeCursor, type Page, type PaginationQuery } from '../../lib/pagination';
import type { ScopedDbFactory } from '../../lib/scopedDb';
import type { AuthContext } from '../../types/express';
import { CURRENT_GUARDIAN_CONSENT_VERSION } from '../account/account.schemas';
import { toProfileDto } from './profile.dto';
import type { ProfileRepository, ProfileRow } from './profile.repository';
import type { AnyProfileDto, ProfileCreate, ProfilePatch } from './profile.schemas';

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

/** 22023 reasons create_my_profile() raises (input checks; 400). */
const CREATE_VALIDATION_REASONS: Record<string, string> = {
  invalid_profile_kind: 'Choose whether this is an adult or a child profile.',
  invalid_display_name: 'Enter a name of 1 to 200 characters.',
  date_of_birth_in_future: 'The date of birth cannot be in the future.',
  date_of_birth_required: 'A child profile needs a date of birth.',
  guardian_consent_required: "A parent or guardian's consent is required to add a child profile.",
  guardian_consent_not_applicable: 'Guardian consent applies to child profiles only.',
  guardian_consent_version_required: 'Say which consent text version the parent or guardian accepted.',
  invalid_guardian_consent_version: 'guardian_consent_version must be YYYY-MM-DD.',
};

/** P0422 reasons create_my_profile() raises (well-formed but refused; 422). */
const CREATE_UNPROCESSABLE_REASONS: Record<string, string> = {
  child_age_out_of_range: 'A child profile is for someone under 18. Add an adult profile instead.',
  adult_age_out_of_range: 'An adult profile is for someone 18 or older. Add a child profile instead.',
  profile_limit_reached: 'This account already has the most profiles allowed (10).',
};

/** SQLSTATE + message raised by create_my_profile()
 * (supabase/migrations/20261207120000_create_my_profile.sql). The database
 * message is a fixed reason code, never user data, so it is safe to match
 * and to return as details.reason. */
export function mapProfileCreateDbError(err: unknown): unknown {
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = e?.code;
  const reason = typeof e?.message === 'string' ? e.message : '';
  if (code === '42501') return AppError.unauthenticated();
  if (isInvalidDateDbError(err)) return invalidDateOfBirth();
  if (code === 'P0401') {
    return new AppError(ErrorCode.FORBIDDEN, 'Please sign in again to continue.', { reason: 'reauthentication_required' });
  }
  if (code === '22023') {
    const message = CREATE_VALIDATION_REASONS[reason];
    if (!message) return AppError.validation('Invalid profile details.');
    // Same details as the request schema gives for this reason (PR #14 M1).
    return AppError.validation(message, reason === 'invalid_guardian_consent_version' ? { reason, current_version: CURRENT_GUARDIAN_CONSENT_VERSION } : { reason });
  }
  if (code === 'P0422') {
    const message = CREATE_UNPROCESSABLE_REASONS[reason];
    return message ? AppError.unprocessable(message, { reason }) : AppError.unprocessable('This profile cannot be added.');
  }
  if (code === '23503') {
    // The caller's Account row is missing (sign-up provisioning did not run).
    // The database detail names the key, so it is never passed through.
    return AppError.conflict('Your account is not fully set up yet, so a profile cannot be added. Please contact support.', {
      reason: 'account_not_provisioned',
    });
  }
  return err;
}

/** D-014 — 22008 (datetime_field_overflow) / 22007 (invalid_datetime_format):
 * Postgres refused a date of birth the request schema let through. The
 * schema rejects impossible dates first; this is the second line, so such a
 * date is a 400, never a 500. The database message (which echoes the value)
 * is not passed on. */
function isInvalidDateDbError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === '22008' || code === '22007';
}

function invalidDateOfBirth(): AppError {
  return AppError.validation('The date of birth is not a real calendar date.', { reason: 'invalid_date_of_birth' });
}

/** D-013 — PATCH may not clear a child's date of birth: CHECK
 * profile_child_requires_dob (23514) refuses it; that is a client error, not
 * a server failure. Matched by constraint name (PostgREST and pg both
 * report it); the error detail (which echoes the row) is never passed on.
 * D-017 — trigger trg_profile_date_of_birth_rules
 * (20261207130000_profile_guardian_hardening.sql) raises the same 22023 /
 * P0422 reasons as create_my_profile(); the service checks first, so these
 * are reached only if the API's and the database's UTC date differ. */
export function mapProfileUpdateDbError(err: unknown): unknown {
  const e = err as { code?: unknown; message?: unknown; constraint?: unknown } | null;
  if (isInvalidDateDbError(err)) return invalidDateOfBirth();
  const reason = typeof e?.message === 'string' ? e.message : '';
  if (e?.code === '22023' && reason.startsWith('date_of_birth_') && CREATE_VALIDATION_REASONS[reason]) {
    return AppError.validation(CREATE_VALIDATION_REASONS[reason], { reason });
  }
  if (e?.code === 'P0422' && reason.endsWith('_age_out_of_range') && CREATE_UNPROCESSABLE_REASONS[reason]) {
    return AppError.unprocessable(CREATE_UNPROCESSABLE_REASONS[reason], { reason });
  }
  if (e?.code !== '23514') return err;
  const text = `${typeof e.constraint === 'string' ? e.constraint : ''} ${typeof e.message === 'string' ? e.message : ''}`;
  if (text.includes('profile_child_requires_dob')) {
    return AppError.validation('A child profile needs a date of birth.', { reason: 'date_of_birth_required' });
  }
  return AppError.validation('Invalid profile details.');
}

/** The date 18 years before `today` (YYYY-MM-DD), as Postgres computes
 * `date - interval '18 years'`: a 29 February that does not exist 18 years
 * earlier becomes 28 February. */
export function adultCutoff(today: string): string {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const year = y - 18;
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`;
}

/** A stored `date` as YYYY-MM-DD (PostgREST returns it so; a driver may
 * return a timestamp string), for comparing with a PATCH value. */
export function sameDate(stored: string | null): string | null {
  return stored === null ? null : String(stored).slice(0, 10);
}

/** D-013 — the date-of-birth rules create_my_profile() applies, for PATCH:
 * a child needs a date of birth that makes them under 18 today (UTC); an
 * adult's is optional but, if given, makes them 18 or over; never a future
 * date (the request schema refuses that first). Returns the error, or null. */
export function dateOfBirthViolation(isChild: boolean, dateOfBirth: string | null, today: string): AppError | null {
  if (dateOfBirth !== null && dateOfBirth > today) {
    return AppError.validation(CREATE_VALIDATION_REASONS.date_of_birth_in_future!, { reason: 'date_of_birth_in_future' });
  }
  const cutoff = adultCutoff(today);
  if (isChild) {
    if (dateOfBirth === null) return AppError.validation(CREATE_VALIDATION_REASONS.date_of_birth_required!, { reason: 'date_of_birth_required' });
    if (dateOfBirth <= cutoff) return AppError.unprocessable(CREATE_UNPROCESSABLE_REASONS.child_age_out_of_range!, { reason: 'child_age_out_of_range' });
  } else if (dateOfBirth !== null && dateOfBirth > cutoff) {
    return AppError.unprocessable(CREATE_UNPROCESSABLE_REASONS.adult_age_out_of_range!, { reason: 'adult_age_out_of_range' });
  }
  return null;
}

const PROFILE_COLUMNS = 'id,account_id, display_name, is_child, date_of_birth, created_at';

export class ProfileService {
  /** dbFactory is optional so existing Layer 4A call sites/tests that only
   * exercise the two GET endpoints are unaffected — it is required only by
   * updateProfile (Layer 4B), which throws clearly if it was omitted rather
   * than silently no-op'ing. */
  constructor(
    private readonly repository: ProfileRepository,
    private readonly dbFactory?: ScopedDbFactory,
    /** Clock for the date-of-birth age rule (tests pin it). */
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Today's UTC calendar date, YYYY-MM-DD (same "today" as create_my_profile()). */
  private today(): string {
    return this.now().toISOString().slice(0, 10);
  }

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
    if (patch.date_of_birth !== undefined) {
      // D-013: the same date-of-birth rules as create_my_profile() (future
      // dates are already refused by the schema). is_child is immutable, so
      // reading it before the write cannot race with a change to it.
      const [current] = await db.select<{ is_child: boolean; date_of_birth: string | null }>('profile', {
        columns: 'is_child, date_of_birth',
        eq: { id: profileId },
        limit: 1,
      });
      if (!current) throw AppError.notFound('Profile not found.');
      // db-review 20261207130000 finding 2: an UNCHANGED birth date is not
      // re-checked (same as the database trigger, which fires only when the
      // value changes). A child Profile whose holder has turned 18 stays a
      // child Profile (is_child is immutable) and must stay editable when
      // the app repeats the stored date next to a new name.
      if (patch.date_of_birth !== sameDate(current.date_of_birth)) {
        const violation = dateOfBirthViolation(current.is_child, patch.date_of_birth, this.today());
        if (violation) throw violation;
        values.date_of_birth = patch.date_of_birth;
      }
    }

    if (Object.keys(values).length === 0) {
      // Only an unchanged birth date was sent: nothing to write.
      const row = await this.repository.getProfileById(auth, profileId);
      if (!row) throw AppError.notFound('Profile not found.');
      return toProfileDto(row);
    }

    let updated: ProfileRow | null;
    try {
      updated = await db.update<ProfileRow>('profile', { id: profileId }, values, PROFILE_COLUMNS);
    } catch (err) {
      throw mapProfileUpdateDbError(err);
    }
    if (!updated) {
      // The scope check above already confirmed access; a null result here
      // means the row vanished between the check and the write (e.g.
      // deleted concurrently) — treat as not-found, not a server error.
      throw AppError.notFound('Profile not found.');
    }
    return toProfileDto({ ...updated, access_scope: scope });
  }

  /** "Add a profile" — creates one adult or child Profile owned by the
   * caller's Account through create_my_profile() (SECURITY DEFINER, run as
   * the caller; it decides the age rules, the recent sign-in for a child,
   * the per-Account cap, and writes the child's guardian grant, extension
   * and the audit row in one transaction). The new Profile is then read back
   * through the same RLS path GET uses, so the response is the standard DTO. */
  async createProfile(auth: AuthContext, input: ProfileCreate): Promise<AnyProfileDto> {
    if (!this.dbFactory) {
      throw AppError.internal();
    }
    const db = this.dbFactory.forUser(auth);
    const isChild = input.kind === 'child';
    let profileId: string;
    try {
      profileId = await db.rpc<string>('create_my_profile', {
        p_display_name: input.display_name,
        p_is_child: isChild,
        p_date_of_birth: input.date_of_birth ?? null,
        p_guardian_consent: isChild ? (input.guardian_consent ?? null) : null,
        // D-022: the consent text version is stored on the guardian grant.
        p_guardian_consent_version: isChild ? (input.guardian_consent_version ?? null) : null,
      });
    } catch (err) {
      throw mapProfileCreateDbError(err);
    }
    const row = await this.repository.getProfileById(auth, profileId);
    if (!row) {
      // Created, but not visible to its creator: would be a database rule
      // defect, never a client error.
      throw AppError.internal();
    }
    return toProfileDto(row);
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

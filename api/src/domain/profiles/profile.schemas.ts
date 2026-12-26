// Layer 4A §2/§7 — Zod schemas for the Profile endpoints' request/response
// contracts (30_API.md §5: "that schema is the source of truth for both
// server-side validation and any generated/shared client types").

import { z } from 'zod';
import { ACCESS_SCOPES } from './profile.repository';
import { CURRENT_GUARDIAN_CONSENT_VERSION, GUARDIAN_CONSENT_VERSIONS } from '../account/account.schemas';

export const profileIdParamSchema = z.object({
  profile_id: z.uuid({ message: 'profile_id must be a valid UUID.' }),
});
export type ProfileIdParam = z.infer<typeof profileIdParamSchema>;

const accessScopeSchema = z.enum(ACCESS_SCOPES);

/** The standard projection: direct owner, full_management, and view_only
 * guardians all see this shape (Layer 4A spec §6; 33_Security_and_Privacy.md
 * has no field-restriction requirement for these three access paths). */
export const profileDtoSchema = z.object({
  id: z.uuid(),
  account_id: z.uuid(),
  display_name: z.string(),
  is_child: z.boolean(),
  date_of_birth: z.string().nullable(),
  created_at: z.iso.datetime({ offset: true }),
  access_scope: accessScopeSchema,
});
export type ProfileDto = z.infer<typeof profileDtoSchema>;

/** The pediatric_weight_management projection (33_Security_and_Privacy.md
 * §9.3): account_id, created_at, and deleted_at are never exposed through
 * this path. */
export const pediatricProfileDtoSchema = z.object({
  id: z.uuid(),
  display_name: z.string(),
  is_child: z.boolean(),
  date_of_birth: z.string().nullable(),
  access_scope: z.literal('pediatric_weight_management'),
});
export type PediatricProfileDto = z.infer<typeof pediatricProfileDtoSchema>;

export type AnyProfileDto = ProfileDto | PediatricProfileDto;

/** D-014: true only for a YYYY-MM-DD date that exists on the calendar
 * (year 0001 or later, as Postgres `date` accepts). `Date.parse('2023-02-30')`
 * is a valid timestamp in V8 (it rolls over to 2 March), so the date is
 * built from its parts and must round-trip unchanged. */
export function isRealCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date_of_birth must be an ISO date (YYYY-MM-DD).')
  .refine(isRealCalendarDate, { message: 'date_of_birth must be a real calendar date.', params: { reason: 'invalid_date_of_birth' } })
  .refine((value) => Date.parse(value) <= Date.now(), { message: 'date_of_birth must not be in the future.', params: { reason: 'date_of_birth_in_future' } });

/** Layer 4B §2 — only the two fields Profile's own Data Dictionary marks
 * user-editable (id/account_id/is_child/created_at/deleted_at are
 * structurally absent from this schema, and are additionally frozen at the
 * database layer by 20260825130000_profile_immutable_columns.sql). */
export const profilePatchSchema = z
  .object({
    display_name: z.string().trim().min(1).max(200).optional(),
    date_of_birth: isoDateSchema.nullable().optional(),
  })
  // Security review L5 (PR #14): unknown fields (account_id, is_child, ...)
  // are refused with 400 instead of silently stripped, like POST.
  .strict()
  .refine((body) => body.display_name !== undefined || body.date_of_birth !== undefined, {
    message: 'At least one of display_name or date_of_birth must be provided.',
  });
export type ProfilePatch = z.infer<typeof profilePatchSchema>;

/** Privacy P2 — DELETE /v1/profiles/:profile_id must name what it does, so a
 * stray call cannot delete a Profile (same contract as DELETE /v1/account). */
export const profileDeleteSchema = z.object({ confirm: z.literal('DELETE') }).strict();

/** "Add a profile" — POST /v1/profiles. Strict: unknown fields (account_id,
 * is_child, scope, consented_at, ...) are rejected, not stripped, because the
 * owner Account, the child flag and the guardian grant are never
 * client-settable (30_API.md §13). `kind` decides is_child. The age rules
 * (child under 18, adult 18 or over), the recent sign-in for a child and the
 * per-Account cap are decided by create_my_profile() in the database
 * (20261207120000_create_my_profile.sql); this schema checks only the shape
 * and the rules that need no stored data. */
/** Same format as account_consent.version and the database CHECK. */
export const CONSENT_VERSION_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export const INVALID_GUARDIAN_CONSENT_VERSION_MESSAGE = 'This consent text version is not one the server accepts. Update the app, then try again.';

/** Security review M1/L1 (PR #14): a string in the YYYY-MM-DD format that is
 * on the server's allow-list (GUARDIAN_CONSENT_VERSIONS). */
export function isAcceptedGuardianConsentVersion(value: unknown): value is string {
  return typeof value === 'string' && CONSENT_VERSION_RE.test(value) && (GUARDIAN_CONSENT_VERSIONS as readonly string[]).includes(value);
}

export const PROFILE_KINDS = ['adult', 'child'] as const;
export type ProfileKind = (typeof PROFILE_KINDS)[number];

export const profileCreateSchema = z
  .object({
    kind: z.enum(PROFILE_KINDS),
    display_name: z.string().trim().min(1).max(200),
    date_of_birth: isoDateSchema.nullable().optional(),
    guardian_consent: z.literal(true).optional(),
    /** D-022 — version (YYYY-MM-DD) of the consent text the guardian was
     * shown and accepted; must be on GUARDIAN_CONSENT_VERSIONS. Any JSON value is taken here and checked below, so a non-string gets
     * the same details.reason as an unknown version (QA, PR #14). */
    guardian_consent_version: z.unknown().optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.kind === 'child') {
      if (body.date_of_birth === undefined || body.date_of_birth === null) {
        ctx.addIssue({ code: 'custom', path: ['date_of_birth'], message: 'A child profile needs a date of birth.', params: { reason: 'date_of_birth_required' } });
      }
      if (body.guardian_consent !== true) {
        ctx.addIssue({ code: 'custom', path: ['guardian_consent'], message: "A parent or guardian's consent is required to add a child profile.", params: { reason: 'guardian_consent_required' } });
      } else if (body.guardian_consent_version === undefined) {
        ctx.addIssue({ code: 'custom', path: ['guardian_consent_version'], message: 'Say which consent text version the parent or guardian accepted.', params: { reason: 'guardian_consent_version_required' } });
      } else if (!isAcceptedGuardianConsentVersion(body.guardian_consent_version)) {
        ctx.addIssue({
          code: 'custom',
          path: ['guardian_consent_version'],
          message: INVALID_GUARDIAN_CONSENT_VERSION_MESSAGE,
          params: { reason: 'invalid_guardian_consent_version', current_version: CURRENT_GUARDIAN_CONSENT_VERSION },
        });
      }
    } else if (body.guardian_consent !== undefined || body.guardian_consent_version !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['guardian_consent'], message: 'guardian_consent applies to child profiles only.', params: { reason: 'guardian_consent_not_applicable' } });
    }
  })
  // The check above guarantees a string (or absent); narrow the type for the service.
  .transform((body) => body as Omit<typeof body, 'guardian_consent_version'> & { guardian_consent_version?: string });
export type ProfileCreate = z.infer<typeof profileCreateSchema>;

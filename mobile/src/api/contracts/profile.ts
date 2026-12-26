// docs/30_API.md §12 — GET /v1/profiles. The pediatric_weight_management
// projection omits account_id and created_at, so neither is required here and
// the app never uses account_id for anything.

import { z } from 'zod';

import { pageSchema } from './common';

/** Documented scopes. Kept as a plain string so a new server scope is shown, not rejected. */
export const KNOWN_ACCESS_SCOPES = ['full_management', 'view_only', 'pediatric_weight_management'] as const;

export const profileSchema = z.object({
  id: z.string().min(1),
  display_name: z.string(),
  is_child: z.boolean(),
  date_of_birth: z.string().nullable().optional(),
  access_scope: z.string().min(1),
});
export type Profile = z.infer<typeof profileSchema>;

export const profilePageSchema = pageSchema(profileSchema);
export type ProfilePage = z.infer<typeof profilePageSchema>;

/**
 * POST /v1/profiles request (Add a profile). `kind` decides is_child on the
 * server and the account comes from the token, so neither is ever sent. A
 * child needs a date of birth, the guardian's consent and the version of the
 * consent text the guardian was shown (D-022); an adult never sends consent.
 */
export type ProfileCreate =
  | { kind: 'adult'; display_name: string; date_of_birth?: string }
  | { kind: 'child'; display_name: string; date_of_birth: string; guardian_consent: true; guardian_consent_version: string };

/** The 201 answer is the same Profile DTO as a GET /v1/profiles item. */
export const profileCreatedSchema = profileSchema;

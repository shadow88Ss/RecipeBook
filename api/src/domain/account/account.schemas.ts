// Privacy layer — account consents, export and deletion (docs/PRIVACY_GAP_REPORT.md P1–P5).
import { z } from 'zod';

/** The documents a user must accept, and their current versions. A new
 * version (a date) makes every account accept again on next sign-in. */
export const REQUIRED_CONSENTS = [
  { document: 'terms', version: '2026-11-30' },
  { document: 'privacy', version: '2026-11-30' },
] as const;

/** D-022 / security review M1 (PR #14) — the guardian consent text versions
 * (YYYY-MM-DD) the server accepts on POST /v1/profiles for a child. Only a
 * version of a text the app has actually shown may be recorded on the
 * guardian grant; any other value (including well-formed but unknown or
 * impossible dates such as 2026-13-45) is refused with 400
 * invalid_guardian_consent_version. The last entry is the current text (the
 * app's GUARDIAN_CONSENT_TEXT_VERSION). Adding a new text: append its date
 * here in the same change that ships the text. The database only checks the
 * format (20261226120000); a reference table with a foreign key is a
 * follow-up before production (DEFECT_REGISTER D-022). */
export const GUARDIAN_CONSENT_VERSIONS = ['2026-12-07'] as const;
export const CURRENT_GUARDIAN_CONSENT_VERSION: string = GUARDIAN_CONSENT_VERSIONS[GUARDIAN_CONSENT_VERSIONS.length - 1]!;

export type ConsentDocument = (typeof REQUIRED_CONSENTS)[number]['document'];

export const consentCreateSchema = z
  .object({
    document: z.enum(['terms', 'privacy']),
    version: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .strict();

export type ConsentCreateInput = z.infer<typeof consentCreateSchema>;

/** DELETE /v1/account must name what it deletes, so a stray call cannot. */
export const accountDeleteSchema = z.object({ confirm: z.literal('DELETE') }).strict();

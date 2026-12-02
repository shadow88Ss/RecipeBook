// Privacy layer — account consents, export and deletion (docs/PRIVACY_GAP_REPORT.md P1–P5).
import { z } from 'zod';

/** The documents a user must accept, and their current versions. A new
 * version (a date) makes every account accept again on next sign-in. */
export const REQUIRED_CONSENTS = [
  { document: 'terms', version: '2026-11-30' },
  { document: 'privacy', version: '2026-11-30' },
] as const;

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

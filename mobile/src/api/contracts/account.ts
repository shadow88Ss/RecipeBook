// Privacy layer — /v1/account contracts (consents, export, deletion).
import { z } from 'zod';

const consentRef = z.object({
  document: z.enum(['terms', 'privacy']),
  version: z.string(),
});

export const consentStatusSchema = z.object({
  required: z.array(consentRef),
  accepted: z.array(
    z.object({
      document: z.string(),
      version: z.string(),
      accepted_at: z.string(),
    }),
  ),
  missing: z.array(consentRef),
});
export type ConsentStatus = z.infer<typeof consentStatusSchema>;
export type ConsentRef = z.infer<typeof consentRef>;

/** The export is the user's own data, shared as-is; only its envelope is checked. */
export const accountExportSchema = z
  .object({
    format: z.literal('myrecipebook-account-export'),
    format_version: z.number(),
  })
  .passthrough();
export type AccountExport = z.infer<typeof accountExportSchema>;

/** 204 No Content. */
export const noContentSchema = z.null();

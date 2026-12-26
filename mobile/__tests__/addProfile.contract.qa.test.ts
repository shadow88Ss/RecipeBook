// QA (independent verification, 2026-12-07) — "Add a profile": the app and
// the API agree on the wire contract. Uses the API's own zod schemas
// (api/src/domain/profiles/profile.schemas.ts) and the API source text, so a
// change on either side that breaks the other fails here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { z } from 'zod';

import { profileCreatedSchema, profileSchema } from '../src/api/contracts/profile';
import { ApiError, type ApiErrorKind } from '../src/api/errors';
import { addProfileFailureText, GUARDIAN_CONSENT_TEXT_VERSION, validateAddProfile } from '../src/features/profile/AddProfileScreen';
import { t } from '../src/i18n';

interface ApiProfileSchemas {
  profileCreateSchema: z.ZodType;
  profileDtoSchema: z.ZodObject<z.ZodRawShape>;
}
// The mobile CI job installs only mobile/node_modules, so the API file's
// `import { z } from 'zod'` is pointed at the app's own zod (same major, 4.x).
jest.mock('zod', () => jest.requireActual('zod'), { virtual: true });
const apiSchemas = jest.requireActual<ApiProfileSchemas>('../../api/src/domain/profiles/profile.schemas');

const repo = join(__dirname, '..', '..');
const apiSource = [
  'api/src/domain/profiles/profile.service.ts',
  'api/src/domain/profiles/profile.schemas.ts',
  'api/src/lib/idempotency.ts',
]
  .map((f) => readFileSync(join(repo, f), 'utf8'))
  .join('\n');
const mobileScreenSource = readFileSync(join(repo, 'mobile/src/features/profile/AddProfileScreen.tsx'), 'utf8');

const TODAY = '2026-12-07';

describe('request body: what the app sends is exactly what the strict API schema accepts', () => {
  const cases = [
    { kind: 'adult', name: '  Grandma  ', dateOfBirth: '', consent: false },
    { kind: 'adult', name: 'Grandpa', dateOfBirth: '1950-01-31', consent: false },
    { kind: 'adult', name: 'Eighteen today', dateOfBirth: '2008-12-07', consent: false },
    { kind: 'child', name: 'Kid', dateOfBirth: '2018-03-04', consent: true },
    { kind: 'child', name: 'Seventeen', dateOfBirth: '2008-12-08', consent: true },
  ] as const;

  it.each(cases)('$kind $dateOfBirth: accepted unchanged (no field stripped or added)', (form) => {
    const checked = validateAddProfile({ ...form }, TODAY);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const parsed = apiSchemas.profileCreateSchema.safeParse(checked.body);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(checked.body);
  });

  it('child body carries exactly kind, display_name, date_of_birth, guardian_consent=true, guardian_consent_version (D-022); adult never carries consent', () => {
    const child = validateAddProfile({ kind: 'child', name: 'Kid', dateOfBirth: '2018-03-04', consent: true }, TODAY);
    const adult = validateAddProfile({ kind: 'adult', name: 'Lee', dateOfBirth: '', consent: true }, TODAY);
    expect(child.ok && Object.keys(child.body).sort()).toEqual(['date_of_birth', 'display_name', 'guardian_consent', 'guardian_consent_version', 'kind']);
    expect(child.ok && child.body).toMatchObject({ guardian_consent: true, guardian_consent_version: GUARDIAN_CONSENT_TEXT_VERSION });
    expect(adult.ok && Object.keys(adult.body).sort()).toEqual(['display_name', 'kind']);
  });

  it('the app refuses locally what the API would refuse (age boundary, consent, required date)', () => {
    const refused = [
      { kind: 'child', name: 'Eighteen today', dateOfBirth: '2008-12-07', consent: true },
      { kind: 'adult', name: 'Seventeen', dateOfBirth: '2008-12-08', consent: false },
      { kind: 'child', name: 'No consent', dateOfBirth: '2018-03-04', consent: false },
      { kind: 'child', name: 'No dob', dateOfBirth: '', consent: true },
      { kind: 'child', name: 'Impossible', dateOfBirth: '2023-02-30', consent: true },
    ] as const;
    for (const form of refused) expect(validateAddProfile({ ...form }, TODAY).ok).toBe(false);
  });
});

describe('response: the API 201 ProfileDto satisfies the app profileCreatedSchema', () => {
  const dto = {
    id: '11111111-1111-4111-8111-111111111111',
    account_id: '22222222-2222-4222-8222-222222222222',
    display_name: 'Kid',
    is_child: true,
    date_of_birth: '2018-03-04',
    created_at: '2026-12-07T10:00:00.000Z',
    access_scope: 'full_management',
  };

  it('a strict API DTO (child and adult with null date) parses in the app', () => {
    for (const body of [dto, { ...dto, is_child: false, date_of_birth: null }]) {
      expect(apiSchemas.profileDtoSchema.strict().parse(body)).toEqual(body);
      expect(profileCreatedSchema.parse(body)).toMatchObject({ id: body.id, display_name: body.display_name, is_child: body.is_child, access_scope: 'full_management' });
    }
  });

  it('every field the app requires is a field the API DTO returns', () => {
    const apiKeys = Object.keys(apiSchemas.profileDtoSchema.shape);
    for (const key of Object.keys(profileSchema.shape)) expect(apiKeys).toContain(key);
  });
});

describe('error reasons: same strings on both sides', () => {
  // 30_API.md §35 error table for POST /v1/profiles.
  const byKind: Record<string, ApiErrorKind> = {
    invalid_display_name: 'validation',
    invalid_date_of_birth: 'validation',
    invalid_idempotency_key: 'validation',
    idempotency_resource_gone: 'conflict',
    date_of_birth_in_future: 'validation',
    date_of_birth_required: 'validation',
    guardian_consent_required: 'validation',
    guardian_consent_not_applicable: 'validation',
    // D-022 (2026-12-26)
    guardian_consent_version_required: 'validation',
    invalid_guardian_consent_version: 'validation',
    invalid_profile_kind: 'validation',
    reauthentication_required: 'forbidden',
    idempotency_key_reused: 'conflict',
    idempotency_request_in_progress: 'conflict',
    account_not_provisioned: 'conflict',
    child_age_out_of_range: 'unprocessable',
    adult_age_out_of_range: 'unprocessable',
    profile_limit_reached: 'unprocessable',
  };
  const generic: Partial<Record<ApiErrorKind, string>> = {
    validation: t('addProfile.error.validation'),
    unprocessable: t('addProfile.error.unprocessable'),
    forbidden: t('addProfile.error.forbidden'),
    conflict: t('addProfile.error.conflictUnknown'),
  };

  it.each(Object.keys(byKind))('%s: the API source emits it and the app shows a specific message (not the generic one)', (reason) => {
    expect(apiSource).toMatch(new RegExp(`['\\s]${reason}['\\s:]`));
    const kind = byKind[reason]!;
    const text = addProfileFailureText(new ApiError(kind, { reason }));
    expect(text).not.toBe(generic[kind]);
    expect(text.length).toBeGreaterThan(0);
  });

  it('every reason the app maps is one the API can return for POST /v1/profiles', () => {
    const block = /const REASON_MESSAGES[^{]*\{([\s\S]*?)\};/.exec(mobileScreenSource)?.[1] ?? '';
    const mapped = [...block.matchAll(/^\s*([a-z_]+):/gm)].map((m) => m[1]);
    const conflictReasons = [...mobileScreenSource.matchAll(/error\.reason === '([a-z_]+)'/g)].map((m) => m[1]);
    expect(mapped.length).toBeGreaterThan(0);
    for (const reason of [...mapped, ...conflictReasons]) expect(Object.keys(byKind)).toContain(reason);
  });
});

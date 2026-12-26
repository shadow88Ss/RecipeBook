// QA (2026-12-26) — D-022: the app sends the version of the parent/guardian
// consent text it shows. The version is only meaningful if it changes when
// the text changes, so the shown text is pinned here to the version. If this
// test fails because the consent wording changed, set
// GUARDIAN_CONSENT_TEXT_VERSION to the date of the change (YYYY-MM-DD) and
// update the pin below in the same commit; never update the pin alone.

import { createHash } from 'node:crypto';

import { ApiError } from '../src/api/errors';
import { addProfileFailureText, GUARDIAN_CONSENT_TEXT_VERSION, validateAddProfile } from '../src/features/profile/AddProfileScreen';
import { t } from '../src/i18n';

const CONSENT_KEYS = ['addProfile.consent.heading', 'addProfile.consent.body', 'addProfile.consent.checkbox'] as const;
const consentText = () => CONSENT_KEYS.map((k) => t(k)).join('\n');
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** version -> sha256 of the consent text shown with that version. */
const PINNED: Record<string, string> = {
  '2026-12-07': 'd28af3912e5a9ea58502844a637d1bb6c4a18935448649fa8bcec4e018693dec',
};

describe('D-022: guardian consent text version', () => {
  it('is a YYYY-MM-DD date (the API and database CHECK format)', () => {
    expect(GUARDIAN_CONSENT_TEXT_VERSION).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
  });

  it('matches the consent text the screen shows (change both together)', () => {
    expect(PINNED[GUARDIAN_CONSENT_TEXT_VERSION]).toBeDefined();
    expect(sha256(consentText())).toBe(PINNED[GUARDIAN_CONSENT_TEXT_VERSION]);
  });

  it('is what a child body carries; an adult body carries none', () => {
    const today = '2026-12-26';
    const kid = validateAddProfile({ kind: 'child', name: 'Kid', dateOfBirth: '2018-03-04', consent: true }, today);
    const adult = validateAddProfile({ kind: 'adult', name: 'Lee', dateOfBirth: '1990-01-01', consent: true }, today);
    expect(kid.ok && kid.body).toMatchObject({ guardian_consent_version: GUARDIAN_CONSENT_TEXT_VERSION });
    expect(adult.ok && 'guardian_consent_version' in adult.body).toBe(false);
  });

  it.each(['guardian_consent_version_required', 'invalid_guardian_consent_version'])('%s shows the "update the app" message', (reason) => {
    expect(addProfileFailureText(new ApiError('validation', { reason }))).toBe(t('addProfile.error.consentVersion'));
  });
});

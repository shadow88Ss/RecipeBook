// Add a profile (an adult family member or a child) — POST /v1/profiles.
//
// - Adult or Child. A child is under 18 on the day the profile is added (UAE
//   Federal Law 3/2016 "Wadeema"; UN Convention on the Rights of the Child).
//   The app checks the form first, but the server decides.
// - A child profile needs a date of birth and the parent or guardian's consent
//   (UAE PDPL, Federal Decree-Law 45/2021). Only the name and date of birth
//   are collected (00_Master §10.1).
// - Adding a child needs a recent sign-in: on 403 reauthentication_required
//   the user re-enters their password, the app signs in again and retries once.
//   An adult never needs this, even after a child attempt asked for it (D-015).
// - Every submit attempt has its own Idempotency-Key. The key is kept only
//   when the previous attempt's outcome is unknown (offline, timed out, or the
//   server still saving it) and the request is unchanged, so a lost answer can
//   never add a profile twice.
// - On success the current selection is pinned BEFORE the profile list is
//   refreshed: an account with one auto-selected profile would otherwise have
//   no selection once it has two, and the app would jump to "Choose a profile".

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import type { Profile, ProfileCreate } from '../../api/contracts/profile';
import { createProfile } from '../../api/endpoints';
import { isApiError } from '../../api/errors';
import { useAuth } from '../../auth/AuthProvider';
import { t, type MessageKey } from '../../i18n';
import { deviceTimeZone, localDate } from '../../lib/dates';
import { useProfiles } from '../../profile/ProfileProvider';
import { useServices } from '../../state/AppProviders';
import { queryKeys } from '../../state/queryClient';
import { Button, Card, Checkbox, Choice, ChoiceRow, Input, Notice, Screen, Text, errorMessage } from '../../ui';

export type ProfileKind = 'adult' | 'child';

export interface AddProfileForm {
  kind: ProfileKind;
  name: string;
  dateOfBirth: string;
  consent: boolean;
}

export const MAX_DISPLAY_NAME_LENGTH = 200;
/** Age of majority: UAE Federal Law 3/2016 and the UN CRC. */
export const ADULT_AGE_YEARS = 18;

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDate(ymd: string): boolean {
  const m = YMD.exec(ymd);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Whether someone born on `dob` is under 18 on `today` (both YYYY-MM-DD). */
export function isUnder18(dob: string, today: string): boolean {
  const eighteenth = `${String(Number(dob.slice(0, 4)) + ADULT_AGE_YEARS).padStart(4, '0')}${dob.slice(4)}`;
  return today < eighteenth;
}

/**
 * Checks the form and builds the request body. Returns every problem found,
 * so the user can fix them all at once; never sends anything itself.
 */
export function validateAddProfile(form: AddProfileForm, today: string): { ok: true; body: ProfileCreate } | { ok: false; problems: MessageKey[] } {
  const problems: MessageKey[] = [];
  const name = form.name.trim();
  if (name.length < 1 || name.length > MAX_DISPLAY_NAME_LENGTH) problems.push('addProfile.invalid.name');

  const dob = form.dateOfBirth.trim();
  if (!dob) {
    if (form.kind === 'child') problems.push('addProfile.invalid.dobRequired');
  } else if (!isCalendarDate(dob)) {
    problems.push('addProfile.invalid.dobFormat');
  } else if (dob > today) {
    problems.push('addProfile.invalid.dobFuture');
  } else if (form.kind === 'child' && !isUnder18(dob, today)) {
    problems.push('addProfile.invalid.childAge');
  } else if (form.kind === 'adult' && isUnder18(dob, today)) {
    problems.push('addProfile.invalid.adultAge');
  }

  if (form.kind === 'child' && !form.consent) problems.push('addProfile.invalid.consent');
  if (problems.length) return { ok: false, problems };

  const body: ProfileCreate =
    form.kind === 'child'
      ? { kind: 'child', display_name: name, date_of_birth: dob, guardian_consent: true, guardian_consent_version: GUARDIAN_CONSENT_TEXT_VERSION }
      : { kind: 'adult', display_name: name, ...(dob ? { date_of_birth: dob } : {}) };
  return { ok: true, body };
}

/** D-022 — version of the parent/guardian consent text this app shows
 * (en.ts `addProfile.consent.heading`, `.body`, `.checkbox`). The server
 * stores it with the guardian grant, so the consent is demonstrable (UAE
 * PDPL). Change it to the date of the change whenever that text changes. */
export const GUARDIAN_CONSENT_TEXT_VERSION = '2026-12-07';

class ReauthFailed extends Error {
  constructor(readonly messageKey: MessageKey) {
    super(messageKey);
  }
}

const REASON_MESSAGES: Record<string, MessageKey> = {
  invalid_display_name: 'addProfile.invalid.name',
  invalid_date_of_birth: 'addProfile.invalid.dobFormat',
  // The app sends its own keys; a rejected one gets a new key next time.
  invalid_idempotency_key: 'addProfile.error.conflictUnknown',
  // A replay after the created profile was deleted: no data comes back.
  idempotency_resource_gone: 'addProfile.error.resourceGone',
  date_of_birth_in_future: 'addProfile.invalid.dobFuture',
  date_of_birth_required: 'addProfile.invalid.dobRequired',
  guardian_consent_required: 'addProfile.invalid.consent',
  guardian_consent_not_applicable: 'addProfile.error.consentNotApplicable',
  guardian_consent_version_required: 'addProfile.error.consentVersion',
  invalid_guardian_consent_version: 'addProfile.error.consentVersion',
  invalid_profile_kind: 'addProfile.error.kind',
  child_age_out_of_range: 'addProfile.invalid.childAge',
  adult_age_out_of_range: 'addProfile.invalid.adultAge',
  profile_limit_reached: 'addProfile.error.limit',
};

export function isReauthRequired(error: unknown): boolean {
  return isApiError(error) && error.kind === 'forbidden' && error.reason === 'reauthentication_required';
}

/** A plain-language message for every way adding a profile can fail. */
export function addProfileFailureText(error: unknown): string {
  if (error instanceof ReauthFailed) return t(error.messageKey);
  if (isApiError(error)) {
    const byReason = error.reason ? REASON_MESSAGES[error.reason] : undefined;
    if ((error.kind === 'validation' || error.kind === 'unprocessable' || error.kind === 'conflict') && byReason) return t(byReason);
    if (error.kind === 'validation') return t('addProfile.error.validation');
    if (error.kind === 'unprocessable') return t('addProfile.error.unprocessable');
    if (error.kind === 'forbidden') return isReauthRequired(error) ? t('yourData.reauth.expired') : t('addProfile.error.forbidden');
    if (error.kind === 'conflict') {
      if (error.reason === 'idempotency_key_reused') return t('addProfile.error.conflict');
      if (error.reason === 'idempotency_request_in_progress') return t('addProfile.error.inProgress');
      if (error.reason === 'account_not_provisioned') return t('addProfile.error.notProvisioned');
      return t('addProfile.error.conflictUnknown');
    }
  }
  return errorMessage(error);
}

const newIdempotencyKey = () => `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;

/**
 * Retry with the same key when the outcome is unknown (offline, timed out) or
 * the server is still working on that key (409 idempotency_request_in_progress):
 * the profile may be created, so a new key could add it twice. The API stores
 * only 2xx answers, so any other failure gets a new key next time.
 */
const keepKeyAfter = (error: unknown) =>
  isApiError(error) && (error.kind === 'offline' || error.kind === 'timeout' || (error.kind === 'conflict' && error.reason === 'idempotency_request_in_progress'));

interface Attempt {
  body: ProfileCreate;
  reauth: boolean;
  /** The profile shown when the user pressed submit; it stays selected. */
  pin: Profile | null;
}

export function AddProfileScreen({ onDone }: { onDone: () => void }) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const { email, userId, signInWithPassword } = useAuth();
  const { selected, select } = useProfiles();

  const [kind, setKind] = useState<ProfileKind>('adult');
  const [name, setName] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [consent, setConsent] = useState(false);
  const [problems, setProblems] = useState<MessageKey[]>([]);
  const [needsReauth, setNeedsReauth] = useState(false);
  const [password, setPassword] = useState('');
  const [pinned, setPinned] = useState<Profile | null>(null);
  const lastKey = useRef<{ key: string; body: string; reusable: boolean } | null>(null);

  function keyFor(body: ProfileCreate): string {
    const serialized = JSON.stringify(body);
    const last = lastKey.current;
    if (last && last.reusable && last.body === serialized) return last.key;
    const key = newIdempotencyKey();
    lastKey.current = { key, body: serialized, reusable: false };
    return key;
  }

  const creator = useMutation({
    mutationFn: async ({ body, reauth }: Attempt) => {
      if (reauth) {
        if (!password) throw new ReauthFailed('yourData.reauth.missing');
        if (!email) throw new ReauthFailed('auth.error.unknown');
        const result = await signInWithPassword(email, password);
        if (!result.ok) throw new ReauthFailed(`auth.error.${result.reason}` as MessageKey);
      }
      const key = keyFor(body);
      try {
        return await createProfile(api, body, key);
      } catch (error) {
        if (lastKey.current?.key === key) lastKey.current.reusable = keepKeyAfter(error);
        throw error;
      }
    },
    onSuccess: async (created, { pin }) => {
      lastKey.current = null;
      // Pin first, so the list growing from one profile to two never clears the selection.
      if (pin) select(pin.id);
      setPinned(pin);
      setNeedsReauth(false);
      const key = queryKeys.profiles(userId);
      queryClient.setQueryData<Profile[]>(key, (old) => (old && !old.some((p) => p.id === created.id) ? [...old, created] : old));
      await queryClient.invalidateQueries({ queryKey: key });
    },
    onError: (error) => {
      if (isReauthRequired(error)) setNeedsReauth(true);
    },
    onSettled: () => setPassword(''),
  });

  function chooseKind(next: ProfileKind) {
    if (next === kind) return;
    setKind(next);
    // Consent is given for one child at a time; switching kind withdraws it.
    setConsent(false);
    setProblems([]);
  }

  function submit() {
    const checked = validateAddProfile({ kind, name, dateOfBirth, consent }, localDate(new Date(), deviceTimeZone()));
    if (!checked.ok) {
      setProblems(checked.problems);
      return;
    }
    setProblems([]);
    // The recent sign-in is for a child only (33 §2.4): an adult is never asked for a password (D-015).
    creator.mutate({ body: checked.body, reauth: needsReauth && checked.body.kind === 'child', pin: selected });
  }

  if (creator.isSuccess) {
    const created = creator.data;
    return (
      <Screen testID="add-profile-screen">
        <Text variant="title">{t('addProfile.title')}</Text>
        <Notice testID="add-profile-done">{t('addProfile.done', { name: created.display_name })}</Notice>
        <Button
          label={t('addProfile.switchTo', { name: created.display_name })}
          onPress={() => {
            select(created.id);
            onDone();
          }}
          testID="add-profile-switch"
        />
        <Button
          label={pinned ? t('addProfile.stayOn', { name: pinned.display_name }) : t('addProfile.stay')}
          variant="secondary"
          onPress={onDone}
          testID="add-profile-stay"
        />
      </Screen>
    );
  }

  const busy = creator.isPending;
  const isChild = kind === 'child';
  // Kept while Adult is chosen, so going back to Child asks for the password again.
  const askPassword = needsReauth && isChild;
  // The server's answer is shown unless the user has since been told what to fix in the form.
  const showServerError = creator.isError && !problems.length && !(isReauthRequired(creator.error) && !creator.variables?.reauth);

  return (
    <Screen testID="add-profile-screen">
      <Text variant="title">{t('addProfile.title')}</Text>
      <Text variant="muted">{t('addProfile.intro')}</Text>

      <Card>
        <Text variant="heading">{t('addProfile.kindLabel')}</Text>
        <ChoiceRow>
          <Choice label={t('addProfile.kind.adult')} selected={kind === 'adult'} onPress={() => chooseKind('adult')} testID="add-profile-kind-adult" />
          <Choice label={t('addProfile.kind.child')} selected={isChild} onPress={() => chooseKind('child')} testID="add-profile-kind-child" />
        </ChoiceRow>
        <Input label={t('addProfile.name')} value={name} onChangeText={setName} autoComplete="off" testID="add-profile-name" />
        <Input
          label={isChild ? t('addProfile.dobChild') : t('addProfile.dobAdult')}
          value={dateOfBirth}
          onChangeText={setDateOfBirth}
          placeholder="YYYY-MM-DD"
          keyboardType="numbers-and-punctuation"
          autoCorrect={false}
          autoCapitalize="none"
          maxLength={10}
          accessibilityHint={t('addProfile.dobHint')}
          testID="add-profile-dob"
        />
      </Card>

      {isChild ? (
        <Card testID="add-profile-consent">
          <Text variant="heading">{t('addProfile.consent.heading')}</Text>
          <Text>{t('addProfile.consent.body')}</Text>
          <Checkbox label={t('addProfile.consent.checkbox')} checked={consent} onChange={setConsent} testID="add-profile-consent-checkbox" />
        </Card>
      ) : null}

      {askPassword ? (
        <Card testID="add-profile-reauth">
          <Text variant="heading">{t('yourData.reauth.heading')}</Text>
          <Text variant="muted">{t('addProfile.reauth.body')}</Text>
          <Input label={t('auth.password')} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoComplete="current-password" testID="add-profile-password" />
        </Card>
      ) : null}

      {problems.length ? (
        <Card testID="add-profile-problems">
          {problems.map((key) => (
            <Text key={key} variant="error" accessibilityRole="alert">
              {t(key)}
            </Text>
          ))}
        </Card>
      ) : null}
      {showServerError ? (
        <Text variant="error" accessibilityRole="alert" testID="add-profile-error">
          {addProfileFailureText(creator.error)}
        </Text>
      ) : null}

      <Button
        label={busy ? t('addProfile.busy') : askPassword ? t('addProfile.reauth.submit') : t('addProfile.submit')}
        onPress={submit}
        busy={busy}
        testID="add-profile-submit"
      />
    </Screen>
  );
}

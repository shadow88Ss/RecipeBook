// Privacy layer — download my data and delete my account
// (docs/PRIVACY_GAP_REPORT.md P1–P4).
//
// Both actions need a fresh sign-in: the user re-enters their password, the
// app signs in again (new token, new sign-in time), and the server checks the
// sign-in is less than 5 minutes old. Deletion also needs "DELETE ACCOUNT"
// typed out (the API body stays { confirm: "DELETE" }).
//
// D-019: the delete section names its scope (the whole account and every
// profile on it, listed by name), points to Profile > Delete this profile for
// removing just one, and with more than one profile needs an extra tick.

import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Share, View } from 'react-native';

import { isApiError } from '../../api/errors';
import { deleteAccount, exportAccountData } from '../../api/endpoints';
import { useAuth } from '../../auth/AuthProvider';
import { t, type MessageKey } from '../../i18n';
import type { Profile } from '../../api/contracts/profile';
import { useProfiles } from '../../profile/ProfileProvider';
import { mayOfferProfileDeletion } from '../../profile/scope';
import { useServices } from '../../state/AppProviders';
import { Button, Card, Checkbox, Input, Notice, Screen, Text, errorMessage } from '../../ui';

/** What the user must type to delete the account (distinct from profile deletion's "DELETE"). */
export const ACCOUNT_DELETE_WORD = 'DELETE ACCOUNT';

/**
 * Profiles that go with the account. An adult Profile shown with a scope other
 * than full_management belongs to someone else (profile_access_scope), so it
 * is left out; child Profiles are listed, since the app cannot tell which
 * account created them (the server deletes only the caller's own).
 */
export function profilesDeletedWithAccount(profiles: readonly Profile[]): Profile[] {
  return profiles.filter((p) => p.is_child || p.access_scope === 'full_management');
}

/** Where "Remove one profile instead" goes: straight to deletion when the selected profile can be deleted alone. */
export type OneProfileTarget = 'delete-profile' | 'profile';

class ReauthFailed extends Error {
  constructor(readonly messageKey: MessageKey) {
    super(messageKey);
  }
}

function failureText(error: unknown): string {
  if (error instanceof ReauthFailed) return t(error.messageKey);
  if (isApiError(error) && error.kind === 'forbidden') return t('yourData.reauth.expired');
  return errorMessage(error);
}

export function YourDataScreen({
  share = (message: string, title: string) => Share.share({ message, title }),
  onRemoveOneProfile,
}: {
  share?: (message: string, title: string) => Promise<unknown>;
  onRemoveOneProfile?: (target: OneProfileTarget) => void;
}) {
  const { api } = useServices();
  const { status: profilesStatus, profiles, selected } = useProfiles();
  const [understood, setUnderstood] = useState(false);
  const { email, signInWithPassword, endDeletedAccountSession } = useAuth();
  const [password, setPassword] = useState('');
  const [typed, setTyped] = useState('');

  async function reauthenticate() {
    if (!password) throw new ReauthFailed('yourData.reauth.missing');
    if (!email) throw new ReauthFailed('auth.error.unknown');
    const result = await signInWithPassword(email, password);
    if (!result.ok) throw new ReauthFailed(`auth.error.${result.reason}` as MessageKey);
  }

  const exporter = useMutation({
    mutationFn: async () => {
      await reauthenticate();
      const data = await exportAccountData(api);
      const date = new Date().toISOString().slice(0, 10);
      await share(JSON.stringify(data, null, 2), `myrecipebook-export-${date}.json`);
    },
    onSettled: () => setPassword(''),
  });

  const remover = useMutation({
    mutationFn: async () => {
      await reauthenticate();
      await deleteAccount(api);
    },
    onSuccess: () => endDeletedAccountSession(),
    onSettled: () => setPassword(''),
  });

  const busy = exporter.isPending || remover.isPending;
  const doomed = profilesDeletedWithAccount(profiles);
  const needsTick = doomed.length > 1;
  const oneProfileTarget: OneProfileTarget = selected && mayOfferProfileDeletion(selected, profiles) ? 'delete-profile' : 'profile';
  const deleteReady = profilesStatus === 'ready' && typed.trim() === ACCOUNT_DELETE_WORD && (!needsTick || understood);
  const deleteBlockedByShare = remover.isError && isApiError(remover.error) && remover.error.kind === 'conflict';

  return (
    <Screen testID="your-data-screen">
      <Text variant="title">{t('yourData.title')}</Text>

      <Card>
        <Text variant="heading">{t('yourData.reauth.heading')}</Text>
        <Text variant="muted">{t('yourData.reauth.body')}</Text>
        <Input label={t('auth.password')} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoComplete="current-password" testID="reauth-password" />
      </Card>

      <Card testID="export-section">
        <Text variant="heading">{t('yourData.export.heading')}</Text>
        <Text>{t('yourData.export.body')}</Text>
        {exporter.isSuccess ? <Notice testID="export-done">{t('yourData.export.done')}</Notice> : null}
        {exporter.isError ? (
          <Text variant="error" testID="export-error">
            {failureText(exporter.error)}
          </Text>
        ) : null}
        <Button
          label={exporter.isPending ? t('yourData.export.busy') : t('yourData.export.submit')}
          onPress={() => exporter.mutate()}
          disabled={busy}
          busy={exporter.isPending}
          variant="secondary"
          testID="export-submit"
        />
      </Card>

      <Card testID="delete-section">
        <Text variant="heading">{t('yourData.delete.heading')}</Text>
        <Text testID="delete-scope">{t('yourData.delete.scope')}</Text>
        {profilesStatus === 'ready' ? (
          <View testID="delete-profile-list" accessibilityRole="list">
            {doomed.map((p) => (
              <Text key={p.id} testID={`delete-profile-name-${p.id}`}>
                {`\u2022 ${p.display_name}`}
              </Text>
            ))}
          </View>
        ) : profilesStatus === 'error' ? (
          <Text variant="error" testID="delete-profiles-error">
            {t('yourData.delete.profilesError')}
          </Text>
        ) : (
          <Text variant="muted" testID="delete-profiles-loading">
            {t('yourData.delete.profilesLoading')}
          </Text>
        )}
        <Text>{t('yourData.delete.body')}</Text>
        <Text variant="muted">{t('yourData.delete.oneProfile.body')}</Text>
        {onRemoveOneProfile ? (
          <Button
            label={t('yourData.delete.oneProfile.open')}
            variant="secondary"
            onPress={() => onRemoveOneProfile(oneProfileTarget)}
            accessibilityHint={t('yourData.delete.oneProfile.hint')}
            testID="delete-one-profile-instead"
          />
        ) : null}
        {needsTick ? (
          <Checkbox label={t('yourData.delete.understand', { count: doomed.length })} checked={understood} onChange={setUnderstood} testID="delete-understand-all" />
        ) : null}
        <Input label={t('yourData.delete.typeLabel')} value={typed} onChangeText={setTyped} autoCapitalize="characters" autoCorrect={false} testID="delete-confirm" />
        {remover.isError ? (
          <Text variant="error" testID="delete-error">
            {deleteBlockedByShare ? t('yourData.delete.shared') : failureText(remover.error)}
          </Text>
        ) : null}
        <Button
          label={remover.isPending ? t('yourData.delete.busy') : t('yourData.delete.submit')}
          onPress={() => remover.mutate()}
          disabled={busy || !deleteReady}
          busy={remover.isPending}
          testID="delete-submit"
        />
      </Card>
    </Screen>
  );
}

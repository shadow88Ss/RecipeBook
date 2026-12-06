// Privacy P2 — delete one Profile (docs/30_API.md §34, PRIVACY_GAP_REPORT P2).
//
// Same safety steps as account deletion (YourDataScreen): the user re-enters
// their password, the app signs in again (the server needs a sign-in less than
// 5 minutes old), and "DELETE" must be typed out. The Profile deleted is the
// one selected when the screen opened; it never changes while the screen is
// open. After a 204 the deleted Profile is dropped from the cache, its cached
// data is removed, and the app switches to the account's own adult Profile
// (or the only one left); otherwise the user picks one.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type { Profile } from '../../api/contracts/profile';
import { deleteProfile } from '../../api/endpoints';
import { isApiError } from '../../api/errors';
import { useAuth } from '../../auth/AuthProvider';
import { t, type MessageKey } from '../../i18n';
import { useProfiles, useSelectedProfile } from '../../profile/ProfileProvider';
import { useServices } from '../../state/AppProviders';
import { queryKeys } from '../../state/queryClient';
import { Button, Card, Input, Notice, Screen, Text, errorMessage } from '../../ui';

class ReauthFailed extends Error {
  constructor(readonly messageKey: MessageKey) {
    super(messageKey);
  }
}

export function deleteProfileFailureText(error: unknown): string {
  if (error instanceof ReauthFailed) return t(error.messageKey);
  if (isApiError(error)) {
    if (error.kind === 'forbidden') return error.reason === 'reauthentication_required' ? t('yourData.reauth.expired') : t('deleteProfile.error.notOwner');
    if (error.kind === 'not_found') return t('deleteProfile.error.notFound');
    if (error.kind === 'conflict' && error.reason === 'profile_has_shared_records') return t('deleteProfile.error.shared');
    if (error.kind === 'unprocessable' && error.reason === 'use_account_deletion') return t('deleteProfile.error.lastAdult');
  }
  return errorMessage(error);
}

/**
 * Which Profile to show after `deletedId` is gone: the account's own adult
 * Profile (adult + full_management is only ever the owner's), else the only
 * one left; null means the user chooses.
 */
export function profileAfterDeletion(profiles: Profile[], deletedId: string): Profile | null {
  const remaining = profiles.filter((p) => p.id !== deletedId);
  return remaining.find((p) => !p.is_child && p.access_scope === 'full_management') ?? (remaining.length === 1 ? remaining[0]! : null);
}

export function DeleteProfileScreen({ onDone }: { onDone: () => void }) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const { email, userId, signInWithPassword } = useAuth();
  const { profiles, selected, select, clearSelection } = useProfiles();
  const current = useSelectedProfile();
  // The target is fixed when the screen opens, so a selection change can never retarget the deletion.
  const [target] = useState(current);
  const [password, setPassword] = useState('');
  const [typed, setTyped] = useState('');
  const [next, setNext] = useState<Profile | null>(null);

  async function reauthenticate() {
    if (!password) throw new ReauthFailed('yourData.reauth.missing');
    if (!email) throw new ReauthFailed('auth.error.unknown');
    const result = await signInWithPassword(email, password);
    if (!result.ok) throw new ReauthFailed(`auth.error.${result.reason}` as MessageKey);
  }

  const remover = useMutation({
    mutationFn: async () => {
      await reauthenticate();
      await deleteProfile(api, target.id);
    },
    onSuccess: async () => {
      const after = profileAfterDeletion(profiles, target.id);
      if (selected?.id === target.id) {
        if (after) select(after.id);
        else clearSelection();
      }
      setNext(after);
      // Drop the deleted Profile at once (no flash of a stale entry), forget
      // everything cached for it, then re-read the list from the server.
      const key = queryKeys.profiles(userId);
      queryClient.setQueryData<Profile[]>(key, (old) => old?.filter((p) => p.id !== target.id));
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'profiles' && q.queryKey[1] === target.id });
      await queryClient.invalidateQueries({ queryKey: key });
    },
    onSettled: () => setPassword(''),
  });

  if (remover.isSuccess) {
    return (
      <Screen testID="delete-profile-screen">
        <Text variant="title">{t('deleteProfile.title')}</Text>
        <Notice testID="delete-profile-done">{t('deleteProfile.done')}</Notice>
        {next ? <Text testID="delete-profile-next">{t('deleteProfile.nowViewing', { name: next.display_name })}</Text> : null}
        <Button label={t('deleteProfile.continue')} onPress={onDone} testID="delete-profile-continue" />
      </Screen>
    );
  }

  return (
    <Screen testID="delete-profile-screen">
      <Text variant="title">{t('deleteProfile.title')}</Text>
      <Card testID="delete-profile-target">
        <Text variant="heading">{target.display_name}</Text>
        <Text>{t('deleteProfile.body', { name: target.display_name })}</Text>
        {target.is_child ? <Text variant="muted">{t('deleteProfile.childBody')}</Text> : null}
      </Card>

      <Card>
        <Text variant="heading">{t('yourData.reauth.heading')}</Text>
        <Text variant="muted">{t('deleteProfile.reauthBody')}</Text>
        <Input label={t('auth.password')} value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoComplete="current-password" testID="delete-profile-password" />
        <Input label={t('deleteProfile.typeLabel')} value={typed} onChangeText={setTyped} autoCapitalize="characters" autoCorrect={false} testID="delete-profile-confirm" />
        {remover.isError ? (
          <Text variant="error" accessibilityRole="alert" testID="delete-profile-error">
            {deleteProfileFailureText(remover.error)}
          </Text>
        ) : null}
        <Button
          label={remover.isPending ? t('deleteProfile.busy') : t('deleteProfile.submit')}
          onPress={() => remover.mutate()}
          disabled={remover.isPending || typed.trim() !== 'DELETE'}
          busy={remover.isPending}
          testID="delete-profile-submit"
        />
      </Card>
    </Screen>
  );
}

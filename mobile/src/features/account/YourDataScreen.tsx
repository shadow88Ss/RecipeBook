// Privacy layer — download my data and delete my account
// (docs/PRIVACY_GAP_REPORT.md P1–P4).
//
// Both actions need a fresh sign-in: the user re-enters their password, the
// app signs in again (new token, new sign-in time), and the server checks the
// sign-in is less than 5 minutes old. Deletion also needs "DELETE" typed out.

import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { Share } from 'react-native';

import { isApiError } from '../../api/errors';
import { deleteAccount, exportAccountData } from '../../api/endpoints';
import { useAuth } from '../../auth/AuthProvider';
import { t, type MessageKey } from '../../i18n';
import { useServices } from '../../state/AppProviders';
import { Button, Card, Input, Notice, Screen, Text, errorMessage } from '../../ui';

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

export function YourDataScreen({ share = (message: string, title: string) => Share.share({ message, title }) }: { share?: (message: string, title: string) => Promise<unknown> }) {
  const { api } = useServices();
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
        <Text>{t('yourData.delete.body')}</Text>
        <Input label={t('yourData.delete.typeLabel')} value={typed} onChangeText={setTyped} autoCapitalize="characters" autoCorrect={false} testID="delete-confirm" />
        {remover.isError ? (
          <Text variant="error" testID="delete-error">
            {deleteBlockedByShare ? t('yourData.delete.shared') : failureText(remover.error)}
          </Text>
        ) : null}
        <Button
          label={remover.isPending ? t('yourData.delete.busy') : t('yourData.delete.submit')}
          onPress={() => remover.mutate()}
          disabled={busy || typed.trim() !== 'DELETE'}
          busy={remover.isPending}
          testID="delete-submit"
        />
      </Card>
    </Screen>
  );
}

// Privacy layer — sign-up consent (docs/PRIVACY_GAP_REPORT.md P5).
//
// After sign-in the app asks the server which document versions this account
// still has to accept. Until they are accepted the app shows the consent
// screen instead of the rest of the app. The server keeps the record (who,
// which version, when); the app never decides on its own that consent exists.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { isApiError } from '../../api/errors';
import { acceptConsent, getConsents } from '../../api/endpoints';
import type { ConsentRef } from '../../api/contracts/account';
import { useAuth } from '../../auth/AuthProvider';
import { t } from '../../i18n';
import { useServices } from '../../state/AppProviders';
import { Button, Card, Choice, ErrorState, LoadingState, Screen, Text, errorMessage } from '../../ui';

export const consentQueryKey = (userId: string | null) => ['account-consents', userId] as const;

export function ConsentGate({ children }: { children: ReactNode }) {
  const { status, userId } = useAuth();
  const { api } = useServices();
  const signedIn = status === 'signed_in';
  const query = useQuery({
    queryKey: consentQueryKey(userId),
    queryFn: ({ signal }) => getConsents(api, signal),
    enabled: signedIn,
    staleTime: Infinity,
  });
  if (!signedIn) return <>{children}</>;
  if (query.isPending) return <LoadingState />;
  if (query.isError) {
    // An API without the privacy layer answers 404: nothing to accept there.
    if (isApiError(query.error) && query.error.kind === 'not_found') return <>{children}</>;
    // 401 is handled by the client (the user is signed out); anything else can be retried.
    return (
      <Screen testID="consent-error">
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      </Screen>
    );
  }
  if (query.data.missing.length === 0) return <>{children}</>;
  return <ConsentScreen missing={query.data.missing} />;
}

const docLabel = (doc: ConsentRef['document']) => t(doc === 'terms' ? 'consent.doc.terms' : 'consent.doc.privacy');

export function ConsentScreen({ missing }: { missing: ConsentRef[] }) {
  const { api } = useServices();
  const { userId, signOut } = useAuth();
  const queryClient = useQueryClient();
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const keyOf = (c: ConsentRef) => `${c.document}:${c.version}`;
  const allChecked = missing.every((c) => checked[keyOf(c)]);

  const accept = useMutation({
    mutationFn: async () => {
      let latest = null;
      for (const consent of missing) latest = await acceptConsent(api, consent);
      return latest;
    },
    onSuccess: (status) => {
      if (status) queryClient.setQueryData(consentQueryKey(userId), status);
    },
  });

  return (
    <Screen testID="consent-screen">
      <Text variant="title">{t('consent.title')}</Text>
      <Text>{t('consent.body')}</Text>
      {missing.map((consent) => (
        <Card key={keyOf(consent)} testID={`consent-${consent.document}`}>
          <Text variant="heading">{docLabel(consent.document)}</Text>
          <Text variant="small">{t('consent.version', { date: consent.version })}</Text>
          <Text variant="muted">{t('consent.pendingText')}</Text>
          <Choice
            label={t('consent.accept', { doc: docLabel(consent.document) })}
            selected={!!checked[keyOf(consent)]}
            onPress={() =>
              setChecked((prev) => ({
                ...prev,
                [keyOf(consent)]: !prev[keyOf(consent)],
              }))
            }
            testID={`accept-${consent.document}`}
          />
        </Card>
      ))}
      {accept.isError ? <Text variant="error">{errorMessage(accept.error)}</Text> : null}
      <Button
        label={accept.isPending ? t('consent.saving') : t('consent.continue')}
        onPress={() => accept.mutate()}
        disabled={!allChecked || accept.isPending}
        busy={accept.isPending}
        testID="consent-continue"
      />
      <Button label={t('consent.signOut')} variant="secondary" onPress={() => void signOut()} testID="consent-sign-out" />
    </Screen>
  );
}

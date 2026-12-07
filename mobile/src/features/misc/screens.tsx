// Layer 12A §19, §27 — the More menu (Recipes, Meal plan and Grocery list,
// built in Layer 12C), plus the Profile/Settings and configuration-error screens.

import { useAuth } from '../../auth/AuthProvider';
import { t } from '../../i18n';
import { useProfiles, useSelectedProfile } from '../../profile/ProfileProvider';
import { mayOfferProfileDeletion, scopeLabel } from '../../profile/scope';
import { useServices } from '../../state/AppProviders';
import { Button, Card, Screen, Text } from '../../ui';

export function MoreScreen({ onOpen }: { onOpen: (area: 'recipes' | 'plan' | 'grocery' | 'your-data') => void }) {
  return (
    <Screen testID="more-screen">
      <Text variant="title">{t('more.title')}</Text>
      <Button label={t('more.recipes')} variant="secondary" onPress={() => onOpen('recipes')} />
      <Button label={t('more.plan')} variant="secondary" onPress={() => onOpen('plan')} />
      <Button label={t('more.grocery')} variant="secondary" onPress={() => onOpen('grocery')} />
      <Button label={t('more.yourData')} variant="secondary" onPress={() => onOpen('your-data')} testID="open-your-data" />
    </Screen>
  );
}

export function ProfileSettingsScreen({ onAddProfile, onDeleteProfile }: { onAddProfile?: () => void; onDeleteProfile?: () => void }) {
  const { email, signOut } = useAuth();
  const { profiles, clearSelection } = useProfiles();
  const profile = useSelectedProfile();
  const { config } = useServices();
  return (
    <Screen testID="profile-screen">
      <Text variant="title">{t('profile.title')}</Text>
      {email ? <Text variant="muted">{t('profile.signedInAs', { email })}</Text> : null}
      <Card>
        <Text variant="small">{t('profile.current')}</Text>
        <Text variant="heading">{profile.display_name}</Text>
        <Text variant="small" testID="current-scope">
          {scopeLabel(profile.access_scope)}
        </Text>
      </Card>
      {profiles.length > 1 ? <Button label={t('profiles.switch')} variant="secondary" onPress={clearSelection} testID="switch-profile" /> : null}
      {onAddProfile ? <Button label={t('profile.add.open')} variant="secondary" onPress={onAddProfile} accessibilityHint={t('profile.add.hint')} testID="open-add-profile" /> : null}
      <Button label={t('auth.signOut')} onPress={() => void signOut()} testID="sign-out" />
      {onDeleteProfile && mayOfferProfileDeletion(profile, profiles) ? (
        <Button label={t('profile.delete.open')} variant="secondary" onPress={onDeleteProfile} accessibilityHint={t('profile.delete.hint')} testID="open-delete-profile" />
      ) : null}
      <Text variant="small">{t('profile.environment', { env: config.environment })}</Text>
    </Screen>
  );
}

/** §7: shown instead of the app when the build's environment is invalid. */
export function ConfigErrorScreen({ issues, showDetails }: { issues: string[]; showDetails: boolean }) {
  return (
    <Screen testID="config-error-screen">
      <Text variant="title">{t('config.title')}</Text>
      <Text>{t('config.body')}</Text>
      {showDetails
        ? issues.map((issue) => (
            <Text key={issue} variant="error">
              {`• ${issue}`}
            </Text>
          ))
        : null}
    </Screen>
  );
}

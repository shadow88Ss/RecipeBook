import { Stack } from 'expo-router';

import { t } from '../../i18n';

export default function AppLayout() {
  return (
    // The tab group has no header of its own, so iOS would label every back
    // button with its route name "(tabs)" (seen on the owner's iPhone,
    // D-011). Show the back chevron only.
    <Stack screenOptions={{ headerBackButtonDisplayMode: 'minimal' }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="log-item" options={{ title: t('logItem.title') }} />
      <Stack.Screen name="scan" options={{ title: t('scan.title') }} />
      <Stack.Screen name="recipes" options={{ title: t('more.recipes') }} />
      <Stack.Screen name="recipe" options={{ title: t('recipes.title') }} />
      <Stack.Screen name="recipe-edit" options={{ title: t('recipes.title') }} />
      <Stack.Screen name="recipe-import" options={{ title: t('recipes.title') }} />
      <Stack.Screen name="plan" options={{ title: t('more.plan') }} />
      <Stack.Screen name="meal-plan" options={{ title: t('more.plan') }} />
      <Stack.Screen name="plan-new" options={{ title: t('more.plan') }} />
      <Stack.Screen name="plan-item" options={{ title: t('more.plan') }} />
      <Stack.Screen name="grocery" options={{ title: t('more.grocery') }} />
      <Stack.Screen name="shopping" options={{ title: t('more.grocery') }} />
      <Stack.Screen name="your-data" options={{ title: t('more.yourData') }} />
      <Stack.Screen name="delete-profile" options={{ title: t('deleteProfile.title') }} />
      <Stack.Screen name="add-profile" options={{ title: t('addProfile.title') }} />
    </Stack>
  );
}

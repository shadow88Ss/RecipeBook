import { useRouter } from 'expo-router';

import { ProfileSettingsScreen } from '../../../features/misc/screens';

export default function ProfileTab() {
  const router = useRouter();
  return <ProfileSettingsScreen onDeleteProfile={() => router.push('/delete-profile')} />;
}

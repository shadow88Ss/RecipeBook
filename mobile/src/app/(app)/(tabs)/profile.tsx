import { useRouter } from 'expo-router';

import { ProfileSettingsScreen } from '../../../features/misc/screens';

export default function ProfileTab() {
  const router = useRouter();
  return <ProfileSettingsScreen onAddProfile={() => router.push('/add-profile')} onDeleteProfile={() => router.push('/delete-profile')} />;
}

import { useRouter } from 'expo-router';

import { DeleteProfileScreen } from '../../features/profile/DeleteProfileScreen';

export default function DeleteProfile() {
  const router = useRouter();
  return <DeleteProfileScreen onDone={() => router.replace('/')} />;
}

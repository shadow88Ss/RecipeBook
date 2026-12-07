import { useRouter } from 'expo-router';

import { AddProfileScreen } from '../../features/profile/AddProfileScreen';

export default function AddProfile() {
  const router = useRouter();
  return <AddProfileScreen onDone={() => (router.canGoBack() ? router.back() : router.replace('/'))} />;
}

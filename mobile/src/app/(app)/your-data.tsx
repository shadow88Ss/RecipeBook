import { useRouter } from 'expo-router';

import { YourDataScreen } from '../../features/account/YourDataScreen';

export default function YourData() {
  const router = useRouter();
  return <YourDataScreen onRemoveOneProfile={(target) => router.push(target === 'delete-profile' ? '/delete-profile' : '/profile')} />;
}

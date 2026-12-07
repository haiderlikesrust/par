import type { Metadata } from 'next';
import { LaunchGate } from '@/components/admin/LaunchGate';

export const metadata: Metadata = {
  title: 'Launch',
  robots: { index: false, follow: false },
};

/**
 * Where the token and its pool are created, once, by the collector wallet.
 * Nothing links here. The page holds no key and no secret: everything it does
 * is a transaction the connected wallet is asked to approve.
 */
export default function Page() {
  return <LaunchGate />;
}

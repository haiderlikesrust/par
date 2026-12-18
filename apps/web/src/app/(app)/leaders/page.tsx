import type { Metadata } from 'next';
import { BRAND } from '@app/shared';
import { Footer } from '@/components/layout/Footer';
import { LeadersView } from '@/components/leaders/LeadersView';

export const metadata: Metadata = {
  title: 'Leaderboard',
  description: `The largest rescues, the wallets the pool has done most for, and the most active traders on the ${BRAND.name} terminal.`,
};

export default function LeadersPage() {
  return (
    <>
      <LeadersView />
      <Footer />
    </>
  );
}

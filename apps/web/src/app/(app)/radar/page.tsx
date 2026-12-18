import type { Metadata } from 'next';
import { BRAND } from '@app/shared';
import { Footer } from '@/components/layout/Footer';
import { RadarView } from '@/components/radar/RadarView';

export const metadata: Metadata = {
  title: 'Live positions',
  description: `Every open position on the ${BRAND.name} terminal, placed by how far it is from liquidation, and what the pool can do for each: a rescue, a refund, or nothing.`,
};

export default function RadarPage() {
  return (
    <>
      <RadarView />
      <Footer />
    </>
  );
}

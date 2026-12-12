import type { Metadata } from 'next';
import { BRAND } from '@app/shared';
import { Suspense } from 'react';
import { Footer } from '@/components/layout/Footer';
import { MeView } from '@/components/me/MeView';

export const metadata: Metadata = {
  title: `My ${BRAND.name}`,
  description:
    'Your open positions and how close each is to liquidation, the rescues and refunds your wallet has had, your place in the refund line, and alerts.',
};

export default function MePage() {
  return (
    <>
      {/* The address in the query string is only known per request. */}
      <Suspense fallback={<div className="mx-auto min-h-[60vh] w-full max-w-6xl px-5 pt-10" aria-busy="true" />}>
        <MeView />
      </Suspense>
      <Footer />
    </>
  );
}

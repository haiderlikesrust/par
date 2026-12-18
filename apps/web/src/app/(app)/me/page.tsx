import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Footer } from '@/components/layout/Footer';
import { MeView } from '@/components/me/MeView';

export const metadata: Metadata = {
  title: 'My account',
  description:
    'Your open positions and how close each is to liquidation, the rescues and refunds your wallet has had, your place in the refund line, and alerts.',
};

export default function MePage() {
  return (
    <>
      {/* The address in the query string is only known per request. */}
      <Suspense fallback={<div className="mx-auto min-h-[60vh] w-full max-w-[1180px] px-4 pt-5 sm:px-6 sm:pt-7 lg:px-8" aria-busy="true" />}>
        <MeView />
      </Suspense>
      <Footer />
    </>
  );
}

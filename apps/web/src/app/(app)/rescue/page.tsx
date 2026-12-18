import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Footer } from '@/components/layout/Footer';
import { RescueView } from '@/components/rescue/RescueView';
import { Page } from '@/components/ui/tiles';

export const metadata: Metadata = {
  title: 'Rescue',
  description: 'Check any Solana wallet’s cover, see the protection and refund pools, and watch rescues as they are sent.',
};

export default function RescuePage() {
  return (
    <>
      {/* The address in the query string is only known per request. */}
      <Suspense
        fallback={
          <Page>
            <div className="min-h-[60vh]" aria-busy="true" />
          </Page>
        }
      >
        <RescueView />
      </Suspense>
      <Footer />
    </>
  );
}

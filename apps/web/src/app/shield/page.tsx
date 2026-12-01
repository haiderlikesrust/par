import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Footer } from '@/components/layout/Footer';
import { ShieldView } from '@/components/shield/ShieldView';

export const metadata: Metadata = {
  title: 'Shield',
  description: 'Check a wallet’s cover, see the protection and refund pools, and watch rescues as they are sent.',
};

export default function ShieldPage() {
  return (
    <>
      {/* The address in the query string is only known per request. */}
      <Suspense fallback={<div className="mx-auto min-h-[60vh] w-full max-w-6xl px-5 pt-10" aria-busy="true" />}>
        <ShieldView />
      </Suspense>
      <Footer />
    </>
  );
}

import type { Metadata } from 'next';
import { Suspense } from 'react';
import { ProfilePage } from '@/components/explorer/ProfilePage';
import { Footer } from '@/components/layout/Footer';

export const metadata: Metadata = {
  title: 'Trader',
  description: 'One wallet’s open positions, trade history, and what the pool paid it, with Solscan links.',
};

type Params = Promise<{ id: string }>;

// The name or address is only known per request, so it is read inside the
// boundary and the shell around it stays static.
async function ProfileForRoute({ params }: { params: Params }) {
  const { id } = await params;
  return <ProfilePage id={decodeURIComponent(id)} />;
}

export default function UserPage({ params }: { params: Params }) {
  return (
    <>
      <Suspense fallback={<div className="mx-auto min-h-[60vh] w-full max-w-[1180px] px-4 pt-5 sm:px-6 sm:pt-7 lg:px-8" aria-busy="true" />}>
        <ProfileForRoute params={params} />
      </Suspense>
      <Footer />
    </>
  );
}

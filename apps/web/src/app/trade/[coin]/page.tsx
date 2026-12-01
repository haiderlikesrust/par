import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Terminal, TerminalSkeleton } from '@/components/trade/Terminal';

export const metadata: Metadata = { title: 'Trade' };

type Params = Promise<{ coin: string }>;

// The market name is only known per request, so it is read inside the
// boundary and the shell around it stays static.
async function TerminalForRoute({ params }: { params: Params }) {
  const { coin } = await params;
  return <Terminal coin={decodeURIComponent(coin)} />;
}

export default function TradePage({ params }: { params: Params }) {
  return (
    <Suspense fallback={<TerminalSkeleton />}>
      <TerminalForRoute params={params} />
    </Suspense>
  );
}

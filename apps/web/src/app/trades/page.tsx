import type { Metadata } from 'next';
import { Footer } from '@/components/layout/Footer';
import { TradesView } from '@/components/trades/TradesView';

export const metadata: Metadata = {
  title: 'Live positions',
  description: 'Every open Hyperliquid position of the wallets that hold a $PARRY tier, with live prices and which ones the Shield can reach.',
};

export default function TradesPage() {
  return (
    <>
      <TradesView />
      <Footer />
    </>
  );
}

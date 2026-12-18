import type { Metadata } from 'next';
import { BRAND } from '@app/shared';
import { ExplorerView } from '@/components/explorer/ExplorerView';
import { Footer } from '@/components/layout/Footer';

export const metadata: Metadata = {
  title: 'Find a trader',
  description: `Look up any trader on ${BRAND.name} by name or wallet address: open positions, trade history, and what the pool paid, with Solscan links.`,
};

export default function ExplorerPage() {
  return (
    <>
      <ExplorerView />
      <Footer />
    </>
  );
}

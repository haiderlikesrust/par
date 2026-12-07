import type { Metadata } from 'next';
import { BRAND } from '@app/shared';
import { DocsView } from '@/components/docs/DocsView';
import { Footer } from '@/components/layout/Footer';

export const metadata: Metadata = {
  title: 'Docs',
  description: `How ${BRAND.name} works: who is covered, when a rescue is sent and when a position is refund only, tiers, the refund queue, where the pool’s money comes from, the trading terminal, the public API, and the limits of all of it.`,
};

export default function DocsPage() {
  return (
    <>
      <DocsView />
      <Footer />
    </>
  );
}

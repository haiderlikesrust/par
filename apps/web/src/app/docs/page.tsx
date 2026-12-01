import type { Metadata } from 'next';
import { DocsView } from '@/components/docs/DocsView';
import { Footer } from '@/components/layout/Footer';

export const metadata: Metadata = {
  title: 'Docs',
  description:
    'How Parry works: who is covered, when a rescue fires and how much is sent, tiers, the refund queue, where the pool’s money comes from, the trading terminal, the public API, and the limits of all of it.',
};

export default function DocsPage() {
  return (
    <>
      <DocsView />
      <Footer />
    </>
  );
}

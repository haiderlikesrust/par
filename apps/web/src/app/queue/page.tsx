import type { Metadata } from 'next';
import { Footer } from '@/components/layout/Footer';
import { QueueView } from '@/components/queue/QueueView';

export const metadata: Metadata = {
  title: 'Refund queue',
  description: 'The first-in, first-out line of liquidated holders, and how much of each refund has been paid.',
};

export default function QueuePage() {
  return (
    <>
      <QueueView />
      <Footer />
    </>
  );
}

import type { Metadata } from 'next';
import { Footer } from '@/components/layout/Footer';
import { ProofView } from '@/components/proof/ProofView';

export const metadata: Metadata = {
  title: 'Payments',
  description:
    'Fees in, rescues and refunds out, and what is still owed: every payment with its Solana transaction, and the pool’s work day by day.',
};

export default function ProofPage() {
  return (
    <>
      <ProofView />
      <Footer />
    </>
  );
}

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CardPreview } from './CardPreview';

export const metadata: Metadata = { title: 'Result cards', robots: { index: false } };

/**
 * A bench for the result cards, with made-up figures, so a card can be looked
 * at without a wallet and an open position. It exists only while developing:
 * a built site answers 404 here.
 */
export default function Page() {
  if (process.env.NODE_ENV === 'production') notFound();
  return <CardPreview />;
}

import { redirect } from 'next/navigation';
import { DEFAULT_COIN } from '@/lib/env';

export default function TradeIndex() {
  redirect(`/trade/${DEFAULT_COIN}`);
}

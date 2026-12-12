'use client';

import { useState } from 'react';
import { PnlCardDialog } from '@/components/share/PnlCardDialog';
import type { CardData } from '@/components/share/card';
import { Button } from '@/components/ui/Button';

/** Made-up figures: trades ahead, behind and very far ahead (to test a long number), a rescue and two refunds. */
type Sample = CardData extends infer C ? (C extends CardData ? Omit<C, 'at'> : never) : never;

const SAMPLES: Record<string, Sample> = {
  'Winning long': { market: 'BTC-PERP', side: 'long', leverage: 25, roePct: 128.4, pnlUsd: 1284.2, entryPx: 46180.5, lastPx: 48552.1, pxDecimals: 1, closed: false },
  'Losing short': { market: 'SOL-PERP', side: 'short', leverage: 50, roePct: -62.35, pnlUsd: -311.75, entryPx: 148.22, lastPx: 150.07, pxDecimals: 2, closed: false },
  'Closed, huge': { market: 'ETH-PERP', side: 'long', leverage: 100, roePct: 2480.6, pnlUsd: 24806.12, entryPx: 2411.35, lastPx: 3009.5, pxDecimals: 2, closed: true },
  'A rescue': { kind: 'rescue', market: 'BTC-PERP', amountUsd: 412.5, roomLeftPct: 1.42, tier: 'Gold' },
  'A refund, part paid': { kind: 'refund', market: 'SOL-PERP', paidUsd: 1240, owedUsd: 2000, lossUsd: 2180.4 },
  'A refund, in full': { kind: 'refund', market: null, paidUsd: 860.25, owedUsd: 860.25, lossUsd: 860.25 },
};

export function CardPreview() {
  const [data, setData] = useState<CardData | null>(null);
  return (
    <main className="mx-auto flex w-full max-w-xl flex-col gap-4 px-6 py-16">
      <h1 className="text-lg font-semibold text-chalk-100">Result cards (development only)</h1>
      <p className="text-sm text-chalk-400">Made-up figures. Pick one to open the card maker.</p>
      <div className="flex flex-wrap gap-2">
        {Object.entries(SAMPLES).map(([name, sample]) => (
          <Button key={name} onClick={() => setData({ ...sample, at: Date.now() } as CardData)}>
            {name}
          </Button>
        ))}
      </div>
      <PnlCardDialog data={data} onClose={() => setData(null)} />
    </main>
  );
}

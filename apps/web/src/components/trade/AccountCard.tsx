'use client';

import type { ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/primitives';
import { cx, fmtUsd, toneOf } from '@/lib/format';
import type { TradingAccount } from '@/lib/venue/account';
import type { AccountRisk } from '@/lib/venue/risk';
import type { FundsTab } from './FundsDialog';

function Row({ label, children, tone }: { label: string; children: ReactNode; tone?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className="text-chalk-500">{label}</span>
      <span className={cx('num', tone ?? 'text-chalk-200')}>{children}</span>
    </div>
  );
}

/** The trading balance, and the way in and out of it. */
export function AccountCard({
  account,
  risk,
  onFunds,
}: {
  account: TradingAccount;
  risk: AccountRisk;
  onFunds: (tab: FundsTab) => void;
}) {
  const ready = account.stage === 'ready';
  const pnl = risk.unrealizedPnl;

  return (
    <section aria-label="Trading balance" className="p-3.5">
      <div className="flex items-center justify-between">
        <h2 className="eyebrow">Trading balance</h2>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="secondary" className="!h-7 !px-2.5 !text-xs" disabled={!ready} onClick={() => onFunds('deposit')}>
            Deposit
          </Button>
          <Button size="sm" variant="ghost" className="!h-7 !px-2 !text-xs" disabled={!ready} onClick={() => onFunds('withdraw')}>
            Withdraw
          </Button>
        </div>
      </div>

      {ready ? (
        <div className="mt-3 space-y-2">
          <Row label="Account value">
            {risk.equity == null ? <Skeleton className="h-3.5 w-16" /> : fmtUsd(risk.equity)}
          </Row>
          <Row label="Free to trade or withdraw">{fmtUsd(risk.free)}</Row>
          <Row label="Unrealised profit or loss" tone={toneOf(pnl) || undefined}>
            {risk.positions.length > 0 ? fmtUsd(pnl, { sign: true }) : '—'}
          </Row>
        </div>
      ) : (
        <p className="mt-3 text-xs leading-relaxed text-chalk-500">
          {account.stage === 'no-wallet'
            ? 'Your trading balance is held in your own Orderly account, opened by your Solana wallet. Connect to see it.'
            : 'Your trading balance is held in your own Orderly account. Enable trading, then deposit USDC from this wallet.'}
        </p>
      )}
    </section>
  );
}

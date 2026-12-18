'use client';

import type { ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { WalletIcon } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/primitives';
import { IconBadge, Tile, TileHead } from '@/components/ui/tiles';
import { cx, fmtUsd, toneOf } from '@/lib/format';
import type { TradingAccount } from '@/lib/venue/account';
import type { AccountRisk } from '@/lib/venue/risk';
import type { FundsTab } from './FundsDialog';

function Row({ label, children, tone }: { label: string; children: ReactNode; tone?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[12.5px]">
      <span className="text-ink-500">{label}</span>
      <span className={cx('num font-medium', tone ?? 'text-ink-200')}>{children}</span>
    </div>
  );
}

/** The trading balance, and the way in and out of it: one figure first, then the two that matter next. */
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
    <Tile as="section" aria-label="Trading balance" pad="sm">
      <TileHead
        title="Trading balance"
        icon={
          <IconBadge tint="sky" size="sm">
            <WalletIcon size={14} />
          </IconBadge>
        }
      />

      {ready ? (
        <>
          <div className="mt-4 px-0.5">
            <div className="text-[12px] font-medium text-ink-500">Account value</div>
            <div className="num mt-1 text-[24px] leading-none font-semibold tracking-[-0.03em] text-ink-100">
              {risk.equity == null ? <Skeleton className="h-6 w-28" /> : fmtUsd(risk.equity)}
            </div>
          </div>
          <div className="mt-4 space-y-2 px-0.5">
            <Row label="Free to trade or withdraw">{fmtUsd(risk.free)}</Row>
            <Row label="Unrealised profit or loss" tone={toneOf(pnl) || undefined}>
              {risk.positions.length > 0 ? fmtUsd(pnl, { sign: true }) : '—'}
            </Row>
          </div>
        </>
      ) : (
        <p className="mt-3 text-[12.5px] leading-relaxed text-ink-500">
          {account.stage === 'no-wallet'
            ? 'Your trading balance is held in your own Orderly account, opened by your Solana wallet. Connect to see it.'
            : 'Your trading balance is held in your own Orderly account. Enable trading, then deposit USDC from this wallet.'}
        </p>
      )}

      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button size="sm" variant="secondary" block disabled={!ready} onClick={() => onFunds('deposit')}>
          Deposit
        </Button>
        <Button size="sm" variant="ghost" block disabled={!ready} onClick={() => onFunds('withdraw')}>
          Withdraw
        </Button>
      </div>
    </Tile>
  );
}

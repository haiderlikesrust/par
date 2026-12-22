'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { DEFAULT_CONFIG } from '@app/shared';
import { QueueIcon, RescueIcon } from '@/components/ui/icons';
import { Empty, Skeleton } from '@/components/ui/primitives';
import { Figure, Tile, type Tint } from '@/components/ui/tiles';
import { noDailyCap } from '@/lib/cover';
import { fmtUsd, fmtUsdCompact } from '@/lib/format';
import { usePool, useRulesConfig } from '@/lib/keeper';
import { plural } from '@/lib/rules';
import { BarSeries } from './BarSeries';
import { InflowIcon } from './glyphs';
import { TintBadge } from './parts';

/** The label at the top of a tinted pool tile: a badge and a name in the tint's ink. */
function TileLabel({ icon, ink, children }: { icon: ReactNode; ink: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5">
      <TintBadge ink={ink} size="sm">
        {icon}
      </TintBadge>
      <span className={`text-[13px] font-semibold ${ink}`}>{children}</span>
    </div>
  );
}

/** One pool figure as a tinted tile: its name, the big number, what it is for, and two small figures under it. */
function PoolTile({
  label,
  tint,
  ink,
  icon,
  value,
  sub,
  boxes,
}: {
  label: string;
  tint: Tint;
  ink: string;
  icon: ReactNode;
  value: ReactNode;
  sub: string;
  boxes: false | undefined | { label: string; value: ReactNode }[];
}) {
  return (
    <Tile as="section" aria-label={label} tint={tint} className="flex flex-col lg:col-span-4">
      <TileLabel ink={ink} icon={icon}>
        {label}
      </TileLabel>
      <Figure className="mt-6" size="lg" value={value} />
      <p className="mt-2 text-[13px] text-ink-400">{sub}</p>
      <dl className="mt-auto grid grid-cols-2 gap-2 pt-5">
        {boxes
          ? boxes.map((b) => (
              <div key={b.label} className="min-w-0 rounded-[16px] bg-white/65 dark:bg-white/[0.07] px-3.5 py-2.5">
                <dt className="truncate text-[12px] text-ink-400">{b.label}</dt>
                <dd className="num mt-0.5 truncate text-[15px] font-semibold text-ink-100">{b.value}</dd>
              </div>
            ))
          : Array.from({ length: 2 }, (_, i) => <div key={i} className="h-[58px] rounded-[16px] bg-white/50 dark:bg-white/[0.07]" />)}
      </dl>
    </Tile>
  );
}

/**
 * The pool as a bento: what each of the two pools holds, what has come in
 * and gone out all time, and the last 30 days as two soft charts.
 */
export function PoolPanel() {
  const { data, isLoading, isError } = usePool();
  const { data: rules } = useRulesConfig();
  // With no daily limit the whole balance can go, so the line under it says what went out today.
  const unpaced = noDailyCap(rules?.dailyPoolSpendCapPct ?? DEFAULT_CONFIG.dailyPoolSpendCapPct);

  if (isError) {
    return (
      <Tile>
        <Empty title="Pool figures are unavailable">The pool service did not answer. This page retries on its own.</Empty>
      </Tile>
    );
  }

  const inflow30 = data?.inflowDaily.reduce((s, p) => s + p.usd, 0);
  const spend30 = data?.spendDaily.reduce((s, p) => s + p.usd, 0);
  const value = (v: string) => (isLoading ? <Skeleton className="h-10 w-36" /> : v);

  return (
    <div className="grid gap-3 sm:gap-4 lg:grid-cols-12">
      {data?.paused && (
        <Tile tint="rose" pad="sm" className="px-5 text-[13.5px] font-medium text-rose-ink lg:col-span-12" role="status">
          Payouts are paused{data.pauseReason ? `: ${data.pauseReason}` : ''}. Nothing is being sent.
        </Tile>
      )}

      <PoolTile
        label="Protection pool"
        tint="iris"
        ink="text-iris-ink"
        icon={<RescueIcon size={14} />}
        value={value(fmtUsd(data?.protection.balanceUsd))}
        sub="Pays for rescues"
        boxes={
          data && [
            { label: 'Sent today', value: fmtUsd(data.protection.spentTodayUsd, { decimals: 0 }) },
            unpaced
              ? { label: 'Spendable today', value: 'No daily limit' }
              : { label: 'Spendable today', value: fmtUsd(data.protection.dailyRemainingUsd, { decimals: 0 }) },
          ]
        }
      />

      <PoolTile
        label="Refund pool"
        tint="peach"
        ink="text-peach-ink"
        icon={<QueueIcon size={14} />}
        value={value(fmtUsd(data?.refund.balanceUsd))}
        sub="Pays back the line, front first"
        boxes={
          data && [
            { label: 'Still owed', value: fmtUsd(data.refund.owedUsd, { decimals: 0 }) },
            {
              label: 'In line',
              value: (
                <Link href="/queue" className="underline decoration-ink-100/20 underline-offset-4 hover:decoration-ink-100">
                  {plural(data.refund.waiting, 'wallet')}
                </Link>
              ),
            },
          ]
        }
      />

      <PoolTile
        label="All-time inflow"
        tint="mint"
        ink="text-mint-ink"
        icon={<InflowIcon size={14} />}
        value={value(fmtUsdCompact(data?.totals.inflowUsd))}
        sub="fees received, in USDC"
        boxes={
          data && [
            { label: plural(data.totals.rescues, 'rescue'), value: fmtUsdCompact(data.totals.rescuedUsd) },
            { label: 'Refunded', value: fmtUsdCompact(data.totals.refundedUsd) },
          ]
        }
      />

      <Tile as="section" aria-label="Last 30 days" className="lg:col-span-8">
        <h3 className="text-[14.5px] font-semibold text-ink-100">Last 30 days</h3>
        <div className="mt-4 grid gap-6 sm:grid-cols-2 sm:gap-8">
          {isLoading ? (
            <>
              <Skeleton className="h-36 w-full rounded-[16px]" />
              <Skeleton className="h-36 w-full rounded-[16px]" />
            </>
          ) : (
            <>
              <BarSeries title="Fees into the pool" data={data?.inflowDaily ?? []} color="var(--color-brand)" total={inflow30} />
              <BarSeries title="Paid out to holders" data={data?.spendDaily ?? []} color="var(--color-up)" total={spend30} />
            </>
          )}
        </div>
      </Tile>

      <Tile as="section" aria-label="Unclaimed fees" tint="sand" className="flex flex-col lg:col-span-4">
        <h3 className="text-[14.5px] font-semibold text-ink-100">Unclaimed on pump.fun</h3>
        <Figure
          className="mt-auto pt-6"
          value={
            isLoading ? (
              <Skeleton className="h-8 w-28" />
            ) : data?.unclaimedFees ? (
              `${data.unclaimedFees.sol.toLocaleString('en-US', { maximumFractionDigits: 3 })} SOL`
            ) : (
              '—'
            )
          }
          sub={
            data?.unclaimedFees?.usd != null
              ? `≈ ${fmtUsd(data.unclaimedFees.usd, { decimals: 0 })}, not in the pool yet`
              : 'trading fees waiting to be claimed'
          }
        />
      </Tile>
    </div>
  );
}

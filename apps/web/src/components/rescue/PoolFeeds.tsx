'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import type { ActivityView, RescueView } from '@app/shared';
import { QueueIcon, RescueIcon } from '@/components/ui/icons';
import { Empty, TierPill } from '@/components/ui/primitives';
import { IconBadge, Row, Tile, TileHead, type Tint } from '@/components/ui/tiles';
import { arrival } from '@/lib/cover';
import { cx, fmtPct, fmtUsd, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useActivity, useRescues } from '@/lib/keeper';
import { InflowIcon, PulseIcon, RefundIcon, TickIcon } from './glyphs';
import { RowSkeletons, TxLink, WalletLink } from './parts';

const MORE = 'text-[12.5px] font-medium text-ink-400 transition-colors hover:text-ink-100';

/** The latest top-ups the pool has sent, one soft row each. */
export function RescueFeed({ className }: { className?: string }) {
  const { data, isLoading, isError } = useRescues(12);
  const ticking = useNow(1000);
  const now = ticking ?? data?.asOf ?? 0;
  return (
    <Tile as="section" aria-label="Latest rescues" pad="sm" className={cx('min-w-0', className)}>
      <TileHead
        className="px-2 pt-1 pb-2"
        title="Latest rescues"
        action={
          <Link href="/proof" className={MORE}>
            All payments
          </Link>
        }
      />
      {isLoading ? (
        <RowSkeletons count={6} />
      ) : isError ? (
        <Empty title="Unavailable right now" />
      ) : !data || data.items.length === 0 ? (
        <Empty
          title="No rescues yet"
          icon={
            <IconBadge tint="iris" size="lg">
              <RescueIcon size={20} />
            </IconBadge>
          }
        >
          The first top-up shows here the moment it is sent.
        </Empty>
      ) : (
        <ul>
          {data.items.map((r: RescueView) => {
            const took = arrival(r, now);
            return (
              <li key={r.id}>
                <Row interactive>
                  <IconBadge tint="iris">
                    <RescueIcon size={16} />
                  </IconBadge>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <WalletLink address={r.address} className="text-[13.5px]" />
                      <span className="hidden sm:inline-flex">
                        <TierPill tier={r.tier} />
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-[12px] text-ink-500">
                      {r.coin ?? 'Account'} · <span className="text-warn">{fmtPct(r.bufferBeforePct, 2)} left</span>
                      {took && (
                        <span
                          className={cx('cursor-help', took.pending && 'text-warn')}
                          title="From the keeper sending the deposit on Solana to the exchange counting it in the account."
                        >
                          {' · '}
                          {took.pending ? took.text : `took ${took.text}`}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    {/* Iris: this is the pool acting. */}
                    <div className="num text-[14px] font-semibold text-brand-400">
                      +{fmtUsd(r.amountUsd)}
                      {r.status !== 'sent' && (
                        <span className="ml-1.5 font-sans text-[11px] font-medium text-warn">
                          {r.status === 'pending' ? 'pending' : 'dry run'}
                        </span>
                      )}
                    </div>
                    <TxLink sig={r.txHash} label={timeAgo(r.ts, now)} className="mt-0.5 text-[12px]" />
                  </div>
                </Row>
              </li>
            );
          })}
        </ul>
      )}
    </Tile>
  );
}

const EVENT: Record<ActivityView['type'], { label: string; tint: Tint; icon: ReactNode }> = {
  rescue: { label: 'Rescue', tint: 'iris', icon: <RescueIcon size={14} /> },
  refund: { label: 'Refund paid', tint: 'mint', icon: <RefundIcon size={14} /> },
  liquidation: { label: 'Liquidation queued', tint: 'peach', icon: <QueueIcon size={14} /> },
  deposit: { label: 'Fees added', tint: 'iris', icon: <InflowIcon size={14} /> },
  pause: { label: 'Payouts paused', tint: 'butter', icon: <PulseIcon size={14} /> },
  resume: { label: 'Payouts resumed', tint: 'mint', icon: <TickIcon size={14} /> },
};

/** Everything the pool has done lately, newest first. */
export function ActivityFeed({ className }: { className?: string }) {
  const { data, isLoading, isError } = useActivity(14);
  const ticking = useNow(1000);
  const now = ticking ?? data?.asOf ?? 0;
  return (
    <Tile as="section" aria-label="Activity" pad="sm" className={cx('min-w-0', className)}>
      <TileHead className="px-2 pt-1 pb-2" title="Activity" />
      {isLoading ? (
        <RowSkeletons count={6} />
      ) : isError ? (
        <Empty title="Unavailable right now" />
      ) : !data || data.items.length === 0 ? (
        <Empty
          title="Nothing has happened yet"
          icon={
            <IconBadge tint="sand" size="lg">
              <PulseIcon size={20} />
            </IconBadge>
          }
        >
          Fees, rescues and refunds are listed here as they happen.
        </Empty>
      ) : (
        <ul>
          {data.items.map((e) => {
            const meta = EVENT[e.type] ?? { label: e.type, tint: 'sand' as Tint, icon: <PulseIcon size={14} /> };
            return (
              <li key={e.id}>
                <Row>
                  <IconBadge tint={meta.tint} size="sm">
                    {meta.icon}
                  </IconBadge>
                  <div className="min-w-0 flex-1 truncate text-[13px]">
                    <span className="font-medium text-ink-100">{meta.label}</span>
                    {e.address && <span className="num ml-2 text-ink-400">{shortAddr(e.address, 4, 4)}</span>}
                    {e.coin && <span className="ml-2 text-ink-500">{e.coin}</span>}
                  </div>
                  <div className="num shrink-0 text-right text-[13px]">
                    {e.amountUsd != null && <span className="font-medium text-ink-100">{fmtUsd(e.amountUsd)}</span>}
                    <span className="ml-3 text-[12px] text-ink-500">{timeAgo(e.ts, now)}</span>
                  </div>
                </Row>
              </li>
            );
          })}
        </ul>
      )}
    </Tile>
  );
}

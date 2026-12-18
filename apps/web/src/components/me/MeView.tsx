'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { BRAND, type PositionView, type WalletResponse } from '@app/shared';
import { AlertsCard } from '@/components/alerts/AlertsCard';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { YourCover } from '@/components/rescue/YourCover';
import { buttonClass } from '@/components/ui/Button';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { RescueIcon, TradeIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, TierPill } from '@/components/ui/primitives';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { REACH_LABEL, REACH_TONE, statusPill } from '@/lib/cover';
import { cx, fmtPct, fmtPx, fmtUsd, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useWalletCover } from '@/lib/keeper';
import { pct, plural, useRules } from '@/lib/rules';
import { SOLANA_ADDRESS, useWallet } from '@/lib/wallet';

/** Positions this close to liquidation, in percent, are shown in amber. Inside the Mayday line they are red. */
const NEAR_PCT = 5;

function distanceTone(d: number | null, line: number): string {
  if (d == null) return 'text-chalk-500';
  if (d <= line) return 'text-down';
  if (d <= NEAR_PCT) return 'text-warn';
  return 'text-chalk-100';
}

/** The first place this wallet holds in the refund line, if it holds one. */
export function placeInLine(w: Pick<WalletResponse, 'queue'>): number | null {
  let best: number | null = null;
  for (const q of w.queue) if (q.position != null && (best === null || q.position < best)) best = q.position;
  return best;
}

function Figure({ label, children, sub, loading }: { label: string; children: ReactNode; sub?: ReactNode; loading: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="eyebrow">{label}</dt>
      <dd className="num mt-1.5 text-2xl text-chalk-100">{loading ? <Skeleton className="h-7 w-24" /> : children}</dd>
      {sub != null && !loading && <dd className="mt-1 text-xs text-chalk-500">{sub}</dd>}
    </div>
  );
}

const TH = 'px-3 py-3 font-normal whitespace-nowrap';
const TD = 'px-3 py-3 whitespace-nowrap';

/** The positions on a phone: two lines each, with the distance to liquidation where the thumb is not. */
function PositionRows({ items, line }: { items: PositionView[]; line: number }) {
  return (
    <ul className="divide-y divide-deep-700/70 sm:hidden">
      {items.map((p) => {
        const long = p.side === 'long';
        return (
          <li key={`${p.coin}:${p.margin}`}>
            <Link href={`/trade/${encodeURIComponent(p.coin)}`} className="flex items-center gap-3 px-5 py-3.5 active:bg-white/[0.03]">
              <CoinLogo coin={p.coin} size={22} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">
                  <span className="font-medium text-chalk-100">{p.coin}</span>{' '}
                  <span className={long ? 'text-up' : 'text-down'}>
                    {long ? 'Long' : 'Short'}
                    {p.leverage != null && ` ${p.leverage}×`}
                  </span>
                </span>
                <span className="num mt-0.5 block truncate text-[11px] text-chalk-500">
                  {fmtUsd(p.valueUsd, { decimals: 0 })} · liq. {fmtPx(p.liqPx)}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span className={cx('num block text-base', distanceTone(p.distancePct, line))}>
                  {p.distancePct == null ? '—' : fmtPct(p.distancePct, p.distancePct < 10 ? 2 : 1)}
                </span>
                <span className="block text-[11px] text-chalk-500">{REACH_LABEL[p.reach]}</span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function Positions({ items, line }: { items: PositionView[]; line: number }) {
  return (
    <div className="hidden overflow-x-auto sm:block">
      <table className="w-full min-w-[680px] text-left text-[13px]">
        <thead>
          <tr className="eyebrow text-[10px]">
            <th className={cx(TH, 'pl-5')}>Market</th>
            <th className={cx(TH, 'text-right')}>Value</th>
            <th className={cx(TH, 'text-right')}>Entry</th>
            <th className={cx(TH, 'text-right')}>Mark</th>
            <th className={cx(TH, 'text-right')}>Liq. price</th>
            <th className={cx(TH, 'text-right')}>To liquidation</th>
            <th className={cx(TH, 'pr-5')}>Cover</th>
          </tr>
        </thead>
        <tbody>
          {items.map((p) => {
            const long = p.side === 'long';
            return (
              <tr key={`${p.coin}:${p.margin}`} className="border-t border-deep-700/70 transition-colors hover:bg-white/[0.025]">
                <td className={cx(TD, 'pl-5')}>
                  <Link href={`/trade/${encodeURIComponent(p.coin)}`} className="flex items-center gap-2 hover:text-chalk-100" title={`Open ${p.coin} on the terminal`}>
                    <CoinLogo coin={p.coin} size={18} />
                    <span className="font-medium text-chalk-100">{p.coin}</span>
                    <span className={long ? 'text-up' : 'text-down'}>
                      {long ? 'Long' : 'Short'}
                      {p.leverage != null && ` ${p.leverage}×`}
                    </span>
                    <span className="text-[11px] text-chalk-500">{p.margin === 'isolated' ? 'isolated' : 'cross'}</span>
                  </Link>
                </td>
                <td className={cx(TD, 'num text-right text-chalk-200')}>{fmtUsd(p.valueUsd)}</td>
                <td className={cx(TD, 'num text-right text-chalk-300')}>{fmtPx(p.entryPx)}</td>
                <td className={cx(TD, 'num text-right text-chalk-300')}>{fmtPx(p.markPx)}</td>
                <td className={cx(TD, 'num text-right text-down')}>{fmtPx(p.liqPx)}</td>
                <td className={cx(TD, 'num text-right', distanceTone(p.distancePct, line))}>
                  {p.distancePct == null ? '—' : fmtPct(p.distancePct, p.distancePct < 10 ? 2 : 1)}
                </td>
                <td className={cx(TD, 'pr-5')}>
                  <Pill tone={REACH_TONE[p.reach]} dot>
                    {REACH_LABEL[p.reach]}
                  </Pill>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Dashboard({ address, isOwn }: { address: string; isOwn: boolean }) {
  const cover = useWalletCover(address);
  const { cfg } = useRules();
  const ticking = useNow(1000);
  const w = cover.data;
  const now = ticking ?? w?.asOf ?? 0;
  const loading = cover.isLoading;
  // An API from before these fields existed leaves them out: the page then shows what it has.
  const positions = w?.positions ?? [];
  const totals = w?.totals;
  const place = w ? placeInLine(w) : null;
  const closest = positions.reduce<number | null>((min, p) => (p.distancePct != null && (min === null || p.distancePct < min) ? p.distancePct : min), null);
  const checked = positions.reduce<number | null>((max, p) => (max === null || p.checkedAt > max ? p.checkedAt : max), null);

  return (
    <>
      <section aria-label="At a glance" className="panel mt-8 p-6">
        {cover.isError ? (
          <Empty title="Your figures are unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
        ) : (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-7 lg:grid-cols-4">
            <Figure
              label="Cover"
              loading={loading}
              sub={w && (w.tier ?? w.balanceTier) ? <TierPill tier={w.tier ?? w.balanceTier} /> : `Follows the ${BRAND.cashtag} in this wallet`}
            >
              {w && (
                <Pill tone={statusPill(w).tone} dot className="!h-7 !px-3 !text-[13px]">
                  {statusPill(w).label}
                </Pill>
              )}
            </Figure>
            <Figure
              label="Rescued so far"
              loading={loading}
              sub={totals ? (totals.rescues > 0 ? `in ${plural(totals.rescues, 'rescue')}` : 'no rescue has been sent') : undefined}
            >
              <span className={totals && totals.rescuedUsd > 0 ? 'text-signal-400' : undefined}>{fmtUsd(totals?.rescuedUsd)}</span>
            </Figure>
            <Figure label="Refunded so far" loading={loading} sub="paid to this wallet">
              {/* Green: money back in a holder's wallet. */}
              <span className={totals && totals.refundedUsd > 0 ? 'text-up' : undefined}>{fmtUsd(totals?.refundedUsd)}</span>
            </Figure>
            <Figure
              label={isOwn ? 'Still owed to you' : 'Still owed'}
              loading={loading}
              sub={
                totals && totals.owedUsd > 0 ? (
                  place != null ? (
                    <Link href="/queue" className="text-chalk-200 underline decoration-deep-500 underline-offset-4 hover:decoration-signal">
                      #{place} in line
                    </Link>
                  ) : (
                    'skipped for now: see the queue'
                  )
                ) : (
                  'nothing is waiting'
                )
              }
            >
              {fmtUsd(totals?.owedUsd)}
            </Figure>
          </dl>
        )}
      </section>

      <section aria-label="Your open positions" className="panel mt-4 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-deep-700 px-5 py-4">
          <h2 className="text-[15px] font-semibold text-chalk-100">
            Open positions
            {closest != null && (
              <span className={cx('num ml-3 text-xs font-normal', distanceTone(closest, cfg.triggerBufferPct))}>
                closest is {fmtPct(closest, closest < 10 ? 2 : 1)} from liquidation
              </span>
            )}
          </h2>
          {checked != null && <span className="eyebrow">Read {timeAgo(checked, now)}</span>}
        </div>
        {loading ? (
          <div className="space-y-3 p-5" aria-busy="true">
            {Array.from({ length: 3 }, (_, i) => (
              <Skeleton key={i} className="h-6 w-full" />
            ))}
          </div>
        ) : cover.isError ? (
          <Empty title="Unavailable right now" />
        ) : positions.length === 0 ? (
          <Empty
            title="No open positions"
            icon={<TradeIcon size={20} />}
            action={
              <Link href="/trade" className={buttonClass('primary', 'md')}>
                Open the terminal
              </Link>
            }
          >
            Positions {isOwn ? 'you open' : 'this wallet opens'} on {BRAND.name} show here, with how far each is from
            liquidation.
          </Empty>
        ) : (
          <>
            <PositionRows items={positions} line={cfg.triggerBufferPct} />
            <Positions items={positions} line={cfg.triggerBufferPct} />
            <p className="border-t border-deep-700 px-5 py-3 text-xs leading-relaxed text-chalk-500">
              These are the keeper’s figures from its last look, a few times a minute. The terminal shows the same
              positions tick by tick. For a covered position the pool tries to add margin at {pct(cfg.triggerBufferPct)}{' '}
              from liquidation, closer at a very high leverage setting: best effort, never a guarantee.
            </p>
          </>
        )}
      </section>

      <div className="mt-4">
        <AlertsCard address={address} />
      </div>

      <h2 className="display mt-14 text-2xl text-chalk-100">{isOwn ? 'Your cover' : 'Its cover'}</h2>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-chalk-400">
        What this wallet holds, what that covers, and every rescue and refund it has had.
      </p>
      <div className="mt-6">
        <YourCover address={address} isOwn={isOwn} />
      </div>
    </>
  );
}

/**
 * One page for a wallet: its positions and how close each is to liquidation,
 * what the pool has done for it, where it stands in the refund line, and its
 * alerts. It is the connected wallet's page, unless the link names another:
 * everything here is public, so an alert can link straight to it.
 */
export function MeView() {
  const search = useSearchParams();
  const { address: connected } = useWallet();
  const param = search.get('address')?.trim();
  const looked = param && SOLANA_ADDRESS.test(param) ? param : undefined;
  const address = looked ?? connected;
  const isOwn = !!address && address === connected;

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <div className="eyebrow flex items-center gap-2.5 text-signal">
          <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
          My {BRAND.name}
        </div>
        <h1 className="display mt-3 max-w-3xl text-4xl text-chalk-100 sm:text-5xl">
          {address && !isOwn ? 'One wallet: its positions, its cover, its money.' : 'Your positions, your cover, your money.'}
        </h1>
        {address && !isOwn && (
          <p className="mt-4 text-sm text-chalk-400">
            Showing <span className="num text-chalk-200">{shortAddr(address, 4, 4)}</span>, which is not the wallet connected
            here.{' '}
            {connected && (
              <Link href="/me" className="text-chalk-200 underline decoration-deep-500 underline-offset-4 hover:decoration-signal">
                Show mine
              </Link>
            )}
          </p>
        )}
        <ModeNote className="mt-6 rounded-lg bg-warn/10 px-4 py-3 text-[13px] text-warn" />

        {address ? (
          <Dashboard address={address} isOwn={isOwn} />
        ) : (
          <section className="plate relative mt-8 overflow-hidden p-8 sm:p-10">
            <div aria-hidden="true" className="pointer-events-none absolute top-1/2 right-[6%] hidden -translate-y-1/2 lg:block">
              <RescueIcon size={220} strokeWidth={0.32} className="text-signal/40" />
            </div>
            <div className="relative">
              <h2 className="display max-w-xl text-2xl text-chalk-100 sm:text-3xl">Connect to see your own page.</h2>
              <p className="mt-4 max-w-xl text-sm leading-relaxed text-chalk-400">
                Your open positions and how close each is to liquidation, the rescues and refunds this wallet has had,
                your place in the refund line, and alerts. Nothing to sign: connecting only shows the site your address.
              </p>
              <div className="mt-6 flex flex-wrap items-center gap-3">
                <ConnectButton size="lg" />
                <Link href="/rescue" className={buttonClass('ghost', 'lg')}>
                  Look up any wallet
                </Link>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

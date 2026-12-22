'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { BRAND, type PositionView, type WalletResponse } from '@app/shared';
import { AlertsCard } from '@/components/alerts/AlertsCard';
import { Avatar } from '@/components/explorer/parts';
import { ModeNote } from '@/components/layout/ModeBadge';
import { DistanceMeter } from '@/components/radar/DistanceMeter';
import { fmtDistance, sideText, zoneText } from '@/components/radar/distance';
import { YourCover } from '@/components/rescue/YourCover';
import { buttonClass } from '@/components/ui/Button';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { CopyIcon, MeIcon, ProofIcon, QueueIcon, RadarIcon, RescueIcon, TradeIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, TierPill } from '@/components/ui/primitives';
import { Figure, IconBadge, Page, PageHeader, SectionTitle, Tile, TileHead, type Tint } from '@/components/ui/tiles';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { REACH_LABEL, REACH_TONE, statusPill } from '@/lib/cover';
import { cx, fmtPx, fmtUsd, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useWalletCover } from '@/lib/keeper';
import { pct, plural, useRules } from '@/lib/rules';
import { SOLANA_ADDRESS, useWallet } from '@/lib/wallet';

/** The first place this wallet holds in the refund line, if it holds one. */
export function placeInLine(w: Pick<WalletResponse, 'queue'>): number | null {
  let best: number | null = null;
  for (const q of w.queue) if (q.position != null && (best === null || q.position < best)) best = q.position;
  return best;
}

function CopyAddress({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(address).catch(() => undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
      title="Copy the whole address"
      className="num inline-flex h-7 items-center gap-1.5 rounded-full bg-paper-750 px-2.5 text-[12.5px] text-ink-300 transition-colors hover:bg-paper-700 hover:text-ink-100"
    >
      {shortAddr(address, 4, 4)}
      {copied ? <span className="font-sans text-[11.5px] font-medium text-up">Copied</span> : <CopyIcon size={12} className="text-ink-500" />}
    </button>
  );
}

/** A tile holding one figure. */
function FigureTile({
  tint,
  label,
  children,
  sub,
  loading,
  className,
}: {
  tint: Tint;
  label: ReactNode;
  children: ReactNode;
  sub?: ReactNode;
  loading: boolean;
  className?: string;
}) {
  return (
    <Tile tint={tint} className={className}>
      {loading ? (
        <div aria-busy="true">
          <Skeleton className="h-4 w-24 !bg-white/60 dark:!bg-white/[0.08]" />
          <Skeleton className="mt-3 h-8 w-28 !bg-white/60 dark:!bg-white/[0.08]" />
        </div>
      ) : (
        <Figure label={label} value={children} sub={sub} />
      )}
    </Tile>
  );
}

/** One open position as a soft row: what it is, then how far it stands from liquidation. */
function PositionRow({ p, line }: { p: PositionView; line: number }) {
  const long = p.side === 'long';
  const market = (
    <span className="flex min-w-0 items-center gap-2.5">
      <CoinLogo coin={p.coin} size={28} />
      <span className="min-w-0">
        <span className="block truncate">
          <span className="font-semibold text-ink-100">{p.coin}</span>{' '}
          <span className={cx('font-medium', long ? 'text-up' : 'text-down')}>{sideText(p)}</span>
        </span>
        <span className="num block truncate text-[12px] text-ink-500">
          {fmtUsd(p.valueUsd, { decimals: 0 })} · {p.margin === 'isolated' ? 'isolated' : 'cross'}
        </span>
      </span>
    </span>
  );
  const distance = (
    <span className="block">
      <span className={cx('num block text-[15px] leading-none font-semibold tracking-tight', zoneText(p.distancePct, line))}>
        {fmtDistance(p.distancePct)}
      </span>
      <DistanceMeter p={p} line={line} className="mt-2" />
    </span>
  );
  return (
    <li>
      <Link
        href={`/trade/${encodeURIComponent(p.coin)}`}
        title={`Open ${p.coin} on the terminal`}
        className="block rounded-[16px] px-3 py-3 text-[13px] transition-colors hover:bg-paper-800"
      >
        {/* Narrow: what it is on the left, the distance on the right. */}
        <span className="flex items-center gap-4 @xl:hidden">
          <span className="min-w-0 flex-1">
            {market}
            <span className="num mt-1 block truncate pl-[2.375rem] text-[12px] text-ink-500">
              Liq. {fmtPx(p.liqPx)} · {REACH_LABEL[p.reach]}
            </span>
          </span>
          <span className="w-[6.5rem] shrink-0">{distance}</span>
        </span>
        {/* Wide: one line. */}
        <span className="hidden grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_8.5rem_8.5rem] items-center gap-4 @xl:grid">
          {market}
          <span className="num min-w-0 text-[12.5px] text-ink-400">
            <span className="block truncate">
              Entry {fmtPx(p.entryPx)} · Mark {fmtPx(p.markPx)}
            </span>
            <span className="block truncate text-down">Liq. {fmtPx(p.liqPx)}</span>
          </span>
          {distance}
          <span className="flex justify-end">
            <Pill tone={REACH_TONE[p.reach]} dot>
              {REACH_LABEL[p.reach]}
            </Pill>
          </span>
        </span>
      </Link>
    </li>
  );
}

function Dashboard({ address, isOwn }: { address: string; isOwn: boolean }) {
  const cover = useWalletCover(address);
  const { cfg } = useRules();
  const ticking = useNow(1000);
  const w = cover.data;
  const now = ticking ?? w?.asOf ?? 0;
  const loading = cover.isLoading;
  const line = cfg.triggerBufferPct;
  // An API from before these fields existed leaves them out: the page then shows what it has.
  const positions = w?.positions ?? [];
  const totals = w?.totals;
  const place = w ? placeInLine(w) : null;
  const closest = positions.reduce<number | null>((min, p) => (p.distancePct != null && (min === null || p.distancePct < min) ? p.distancePct : min), null);
  const checked = positions.reduce<number | null>((max, p) => (max === null || p.checkedAt > max ? p.checkedAt : max), null);
  const tier = w ? (w.tier ?? w.balanceTier) : null;

  return (
    <>
      {cover.isError ? (
        <Tile>
          <Empty title="Your figures are unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
        </Tile>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-12">
          {/* the wallet and its cover */}
          <Tile className="col-span-2 flex flex-col lg:col-span-6 lg:row-span-2">
            <div className="flex min-w-0 items-center gap-3.5">
              <Avatar address={address} size={52} />
              <div className="min-w-0">
                <div className="text-[14.5px] font-semibold text-ink-100">{isOwn ? 'Your wallet' : 'This wallet'}</div>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <CopyAddress address={address} />
                  <Link
                    href={`/u/${encodeURIComponent(address)}`}
                    className="inline-flex h-7 items-center rounded-full px-2.5 text-[12.5px] text-ink-400 ring-1 ring-paper-700 transition-colors hover:bg-paper-750 hover:text-ink-100"
                  >
                    Public page
                  </Link>
                </div>
              </div>
            </div>
  
            <div className="mt-6 rounded-[18px] bg-paper-750 p-4">
              <div className="text-[12.5px] font-medium text-ink-500">Cover</div>
              {loading || !w ? (
                <Skeleton className="mt-2 h-8 w-40 !bg-paper-700" />
              ) : (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Pill tone={statusPill(w).tone} dot className="!h-8 !px-3.5 !text-[13.5px]">
                    {statusPill(w).label}
                  </Pill>
                  {tier ? <TierPill tier={tier} className="!h-8 !px-3.5 !text-[13px]" /> : <span className="text-[12.5px] text-ink-500">Follows the {BRAND.cashtag} in this wallet</span>}
                </div>
              )}
            </div>
  
            <div className="mt-auto flex items-center justify-between gap-3 pt-5 text-[13px]">
              <span className="text-ink-500">Closest position</span>
              {loading ? (
                <Skeleton className="h-5 w-20" />
              ) : closest != null ? (
                <span className={cx('num font-semibold', zoneText(closest, line))}>{fmtDistance(closest)} from liquidation</span>
              ) : (
                <span className="text-ink-500">nothing open</span>
              )}
            </div>
          </Tile>
  
          <FigureTile
            tint="iris"
            className="lg:col-span-3"
            loading={loading}
            label={<span className="text-iris-ink">Rescued so far</span>}
            sub={totals ? (totals.rescues > 0 ? `in ${plural(totals.rescues, 'rescue')}` : 'no rescue has been sent') : undefined}
          >
            <span className={totals && totals.rescuedUsd > 0 ? 'text-brand-400' : undefined}>{fmtUsd(totals?.rescuedUsd)}</span>
          </FigureTile>
          <FigureTile tint="mint" className="lg:col-span-3" loading={loading} label={<span className="text-mint-ink">Refunded so far</span>} sub="paid to this wallet">
            {/* Green: money back in a holder's wallet. */}
            <span className={totals && totals.refundedUsd > 0 ? 'text-up' : undefined}>{fmtUsd(totals?.refundedUsd)}</span>
          </FigureTile>
  
          {/* the refund line */}
          <Tile tint="peach" className="col-span-2 flex flex-col justify-between gap-4 sm:flex-row sm:items-end lg:col-span-6">
            {loading ? (
              <div aria-busy="true">
                <Skeleton className="h-4 w-28 !bg-white/60 dark:!bg-white/[0.08]" />
                <Skeleton className="mt-3 h-8 w-32 !bg-white/60 dark:!bg-white/[0.08]" />
              </div>
            ) : (
              <Figure
                label={<span className="text-peach-ink">{isOwn ? 'Still owed to you' : 'Still owed'}</span>}
                value={fmtUsd(totals?.owedUsd)}
                sub={totals && totals.owedUsd > 0 ? (place != null ? `#${place} in the refund line` : 'skipped for now: see the queue') : 'nothing is waiting'}
              />
            )}
            <Link href="/queue" className={cx(buttonClass('secondary', 'sm'), 'shrink-0 self-start sm:self-auto')}>
              <QueueIcon size={14} />
              {place != null ? 'See my place' : 'See the refund line'}
            </Link>
          </Tile>
        </div>
      )}

      <div className="mt-3 grid gap-3 sm:mt-4 sm:gap-4 lg:grid-cols-12 lg:items-start">
        <Tile as="section" pad="sm" aria-label={isOwn ? 'Your open positions' : 'Open positions'} className="lg:col-span-8">
          <TileHead
            className="px-2 pt-1 pb-3"
            title="Open positions"
            icon={
              <IconBadge tint="rose" size="sm">
                <RadarIcon size={14} />
              </IconBadge>
            }
            sub={
              closest != null ? (
                <>
                  Closest is <span className={cx('num font-medium', zoneText(closest, line))}>{fmtDistance(closest)}</span> from liquidation
                </>
              ) : (
                'How far each is from liquidation'
              )
            }
            action={checked != null ? <Pill>Read {timeAgo(checked, now)}</Pill> : undefined}
          />
          {loading ? (
            <div className="space-y-2 p-1" aria-busy="true">
              {Array.from({ length: 3 }, (_, i) => (
                <Skeleton key={i} className="h-14 w-full rounded-[16px]" />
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
              Positions {isOwn ? 'you open' : 'this wallet opens'} on {BRAND.name} show here, with how far each is from liquidation.
            </Empty>
          ) : (
            <>
              <ul className="@container space-y-0.5">
                {positions.map((p) => (
                  <PositionRow key={`${p.coin}:${p.margin}`} p={p} line={line} />
                ))}
              </ul>
              <p className="px-3 pt-3 pb-1 text-[12.5px] leading-relaxed text-ink-500">
                The keeper’s figures from its last look, a few times a minute; the terminal shows the same positions tick by tick.
                For a covered position the pool tries to add margin at {pct(line)} from liquidation, closer at a very high leverage
                setting: best effort, never a guarantee.
              </p>
            </>
          )}
        </Tile>

        <AlertsCard address={address} className="lg:col-span-4" />
      </div>

      <SectionTitle title={isOwn ? 'Your cover' : 'Its cover'} sub="What this wallet holds, what that covers, and every rescue and refund it has had." />
      <YourCover address={address} isOwn={isOwn} />
    </>
  );
}

/** Before a wallet is connected: what this page would show, and the way in. */
function Welcome() {
  const items: { tint: Tint; icon: ReactNode; text: string }[] = [
    { tint: 'rose', icon: <RadarIcon size={14} />, text: 'Your open positions, and how close each is to liquidation' },
    { tint: 'iris', icon: <RescueIcon size={14} />, text: 'The rescues the pool has sent you' },
    { tint: 'peach', icon: <QueueIcon size={14} />, text: 'Your place in the refund line' },
    { tint: 'mint', icon: <ProofIcon size={14} />, text: 'Every refund paid to you, with its transaction' },
  ];
  return (
    <div className="grid gap-3 sm:gap-4 lg:grid-cols-12">
      <Tile tint="iris" pad="lg" className="flex flex-col lg:col-span-7">
        <IconBadge tint="white" size="lg" className="!bg-paper-850 !text-iris-ink">
          <MeIcon size={20} />
        </IconBadge>
        <h2 className="mt-5 text-[22px] font-semibold tracking-[-0.02em] text-ink-100">Connect to see your account</h2>
        <p className="mt-2 max-w-lg text-[14px] leading-relaxed text-iris-ink">
          Nothing to sign: connecting only shows the site your address. Alerts can be switched on from here too.
        </p>
        <div className="mt-auto flex flex-wrap items-center gap-3 pt-7">
          <ConnectButton size="lg" />
          <Link href="/rescue" className={buttonClass('ghost', 'lg')}>
            Look up any wallet
          </Link>
        </div>
      </Tile>
      <Tile className="lg:col-span-5">
        <TileHead title="What you will find here" />
        <ul className="mt-3 space-y-1">
          {items.map((it) => (
            <li key={it.text} className="flex items-center gap-3 rounded-[16px] px-1 py-2 text-[13.5px] text-ink-300">
              <IconBadge tint={it.tint} size="sm">
                {it.icon}
              </IconBadge>
              {it.text}
            </li>
          ))}
        </ul>
      </Tile>
    </div>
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
    <Page>
      <PageHeader
        title="My account"
        icon={
          <IconBadge tint="iris" size="lg">
            <MeIcon size={20} />
          </IconBadge>
        }
        description={
          address && !isOwn ? (
            <>
              Showing <span className="num text-ink-200">{shortAddr(address, 4, 4)}</span>, which is not the wallet connected here.
              {connected && (
                <>
                  {' '}
                  <Link href="/me" className="text-ink-200 underline decoration-paper-500 underline-offset-4 hover:decoration-brand">
                    Show mine
                  </Link>
                </>
              )}
            </>
          ) : (
            'Your positions, your cover and your refunds in one place.'
          )
        }
      />
      <ModeNote className="mb-4 rounded-[16px] bg-butter px-4 py-3 text-[13px] text-butter-ink" />

      {address ? <Dashboard address={address} isOwn={isOwn} /> : <Welcome />}
    </Page>
  );
}

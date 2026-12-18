'use client';

import Link from 'next/link';
import { useMemo } from 'react';
import { BRAND, type TradeView } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { buttonClass } from '@/components/ui/Button';
import { ExplorerIcon, MeIcon } from '@/components/ui/icons';
import { Empty, Skeleton } from '@/components/ui/primitives';
import { IconBadge, Page, PageHeader, SectionTitle, Tile, TileHead } from '@/components/ui/tiles';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { cx, fmtUsd, fmtUsdCompact, shortAddr, timeAgo, toneOf } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useProfile, useProfiles, useTrades } from '@/lib/keeper';
import { plural } from '@/lib/rules';
import { useWallet } from '@/lib/wallet';
import { Avatar, TradeFeed, profileHref, tradeAction } from './parts';
import { UserSearch } from './UserSearch';

/** The connected wallet's own way in: to its page, by name when it has one. */
function Yours({ address }: { address: string }) {
  const { data } = useProfile(address);
  const name = data?.profile.username ?? null;
  return (
    <Tile className="flex flex-col lg:col-span-4">
      <TileHead title="Your page" sub="What others see when they look you up." />
      <div className="mt-5 flex min-w-0 items-center gap-3">
        <Avatar address={address} size={44} />
        <span className="min-w-0">
          <span className="block truncate text-[15px] font-semibold text-ink-100">{name ?? 'No name yet'}</span>
          <span className="num block truncate text-[12.5px] text-ink-500">{shortAddr(address, 6, 6)}</span>
        </span>
      </div>
      <div className="mt-auto pt-5">
        <Link href={profileHref(name, address)} className={buttonClass(name ? 'secondary' : 'primary', 'sm', true)}>
          {name ? 'Open my page' : 'Pick a name'}
        </Link>
      </div>
    </Tile>
  );
}

/** Before a wallet is connected: what connecting would give. */
function ConnectTile() {
  return (
    <Tile className="flex flex-col lg:col-span-4">
      <TileHead
        title="Your page"
        icon={
          <IconBadge tint="sky" size="sm">
            <MeIcon size={14} />
          </IconBadge>
        }
      />
      <p className="mt-3 text-[13.5px] leading-relaxed text-ink-400">
        Connect a wallet to open your own page and pick a name. A name is optional and free.
      </p>
      <div className="mt-auto pt-5">
        <ConnectButton size="sm" />
      </div>
    </Tile>
  );
}

interface Trader {
  address: string;
  username: string | null;
  last: TradeView;
  trades: number;
  volumeUsd: number;
  /** Profit on what was closed in these trades. Null when none of them closed anything. */
  pnlUsd: number | null;
}

/** The wallets in the latest trades, newest first, with what those trades add up to. */
function tradersOf(items: TradeView[], max: number): Trader[] {
  const by = new Map<string, Trader>();
  for (const t of items) {
    const seen = by.get(t.address);
    if (seen) {
      seen.trades += 1;
      seen.volumeUsd += t.valueUsd;
      if (t.pnlUsd !== null) seen.pnlUsd = (seen.pnlUsd ?? 0) + t.pnlUsd;
      continue;
    }
    if (by.size >= max) continue;
    by.set(t.address, { address: t.address, username: t.username, last: t, trades: 1, volumeUsd: t.valueUsd, pnlUsd: t.pnlUsd });
  }
  return [...by.values()];
}

/** A card per wallet that traded lately: who, what they did last, and two figures. */
function TradingLately() {
  // The same page of trades the list below asks for: one request serves both.
  const { data, isLoading, isError } = useTrades(null);
  const now = useNow(15_000);
  const traders = useMemo(() => tradersOf(data?.items ?? [], 8), [data]);

  if (isLoading) {
    return (
      <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4" aria-busy="true">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-[11.5rem] rounded-tile" />
        ))}
      </div>
    );
  }
  if (isError || traders.length === 0) {
    return (
      <Tile>
        <Empty title={isError ? 'Unavailable right now' : 'Nobody has traded yet'}>
          {isError ? 'The trades did not load. The page retries on its own.' : 'Traders show here as soon as the keeper sees their first trade.'}
        </Empty>
      </Tile>
    );
  }
  return (
    // On a phone the cards scroll sideways in one row, so the list under them is still near.
    <ul className="no-scrollbar -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:grid-cols-2 sm:gap-4 sm:overflow-visible sm:px-0 sm:pb-0 lg:grid-cols-4">
      {traders.map((t) => (
        <li key={t.address} className="w-[15.5rem] min-w-0 shrink-0 snap-start sm:w-auto">
          <Tile as={Link} href={profileHref(t.username, t.address)} interactive pad="md" className="flex h-full flex-col">
            <div className="flex min-w-0 items-center gap-3">
              <Avatar address={t.address} size={40} />
              <span className="min-w-0">
                <span className={cx('block truncate text-[14.5px] text-ink-100', t.username ? 'font-semibold' : 'num font-medium')}>
                  {t.username ?? shortAddr(t.address, 4, 4)}
                </span>
                <span className="block truncate text-[12px] text-ink-500">
                  {tradeAction(t.last)} {t.last.coin}
                </span>
              </span>
            </div>
            <dl className="mt-auto grid grid-cols-2 gap-2 pt-5">
              <div className="rounded-[14px] bg-paper-750 px-3 py-2.5">
                <dt className="text-[11.5px] text-ink-500">Traded</dt>
                <dd className="num mt-0.5 text-[15px] font-semibold text-ink-100">{fmtUsdCompact(t.volumeUsd)}</dd>
              </div>
              <div className="rounded-[14px] bg-paper-750 px-3 py-2.5">
                <dt className="text-[11.5px] text-ink-500">Closed</dt>
                <dd className={cx('num mt-0.5 text-[15px] font-semibold', t.pnlUsd === null ? 'text-ink-500' : toneOf(t.pnlUsd, 0, 'text-ink-100'))}>
                  {t.pnlUsd === null ? '—' : fmtUsd(t.pnlUsd, { sign: true, decimals: 0 })}
                </dd>
              </div>
            </dl>
            <p className="mt-2.5 truncate text-[11.5px] text-ink-500">
              {plural(t.trades, 'trade')} lately
              {now !== null && ` · last ${timeAgo(t.last.ts, now)}`}
            </p>
          </Tile>
        </li>
      ))}
    </ul>
  );
}

function NewNames() {
  const { data, isLoading, isError } = useProfiles(10);
  const now = useNow(30_000);
  return (
    <Tile as="section" pad="sm" aria-label="Newest names">
      <TileHead
        className="px-2 pt-1 pb-2"
        title="Newest names"
        sub={data ? `${plural(data.total, 'wallet')} with a name` : 'Wallets that picked a name'}
      />
      {isLoading ? (
        <div className="space-y-2 p-1" aria-busy="true">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-11 w-full rounded-[16px]" />
          ))}
        </div>
      ) : isError || !data ? (
        <Empty title="Unavailable right now">The list did not load. The page retries on its own.</Empty>
      ) : data.items.length === 0 ? (
        <Empty title="Nobody yet">The first wallet to pick a name shows here.</Empty>
      ) : (
        <ul className="space-y-0.5">
          {data.items.map((p) => (
            <li key={p.address}>
              <Link
                href={profileHref(p.username, p.address)}
                className="flex items-center gap-3 rounded-[16px] px-2.5 py-2 transition-colors hover:bg-paper-750"
              >
                <Avatar address={p.address} size={30} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-medium text-ink-100">{p.username}</span>
                  <span className={cx('block truncate text-[12px] text-ink-500', !p.bio && 'num')}>{p.bio || shortAddr(p.address, 6, 6)}</span>
                </span>
                {p.createdAt != null && now !== null && <span className="shrink-0 text-[12px] text-ink-500">{timeAgo(p.createdAt, now)}</span>}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Tile>
  );
}

export function ExplorerView() {
  const { address } = useWallet();
  return (
    <Page>
      <PageHeader
        title="Find a trader"
        description="Search a name or paste a wallet address."
        icon={
          <IconBadge tint="sky" size="lg">
            <ExplorerIcon size={20} />
          </IconBadge>
        }
      />
      <ModeNote className="mb-4 rounded-[16px] bg-butter px-4 py-3 text-[13px] text-butter-ink" />

      <div className="grid gap-3 sm:gap-4 lg:grid-cols-12">
        {/* Above the tiles after it, so the results that hang under the box are not covered. */}
        <Tile tint="sky" pad="none" className="z-10 p-5 sm:p-8 lg:col-span-8">
          <h2 className="text-[19px] font-semibold tracking-[-0.015em] text-ink-100">Who are you looking for?</h2>
          <p className="mt-1.5 max-w-xl text-[14px] leading-relaxed text-sky-ink">
            Every wallet has a page: what it has open, what it traded, and what the pool paid it.
          </p>
          <UserSearch size="lg" className="mt-5" />
          <p className="mt-3 text-[12.5px] text-sky-ink/80">Type two letters of a name, or paste a whole address and press Enter.</p>
        </Tile>
        {address ? <Yours address={address} /> : <ConnectTile />}
      </div>

      <SectionTitle title="Trading lately" sub={`Wallets in the latest trades on ${BRAND.name}.`} />
      <TradingLately />

      <div className="mt-3 grid gap-3 sm:mt-4 sm:gap-4 lg:grid-cols-12">
        <Tile as="section" pad="sm" aria-label="Latest trades" className="lg:col-span-8">
          <TileHead className="px-2 pt-1 pb-3" title="Latest trades" sub="Every change in a position here, as the keeper saw it." />
          <TradeFeed key="everyone" address={null} showUser empty="No trade recorded yet. The record starts when the explorer was switched on." />
        </Tile>

        <div className="space-y-3 sm:space-y-4 lg:col-span-4">
          <NewNames />
          <Tile tint="sand">
            <h2 className="text-[14.5px] font-semibold text-ink-100">Where this comes from</h2>
            <p className="mt-2 text-[13.5px] leading-relaxed text-ink-400">
              Open positions are public at Orderly. The keeper reads them every few seconds and writes down what changed. A price with ≈ is the
              market price at that look, not the exact fill.
            </p>
            <p className="mt-2 text-[13.5px] leading-relaxed text-ink-400">
              Trades are not Solana transactions. Rescues and refunds are, and each links to Solscan on the wallet’s page.
            </p>
          </Tile>
        </div>
      </div>
    </Page>
  );
}

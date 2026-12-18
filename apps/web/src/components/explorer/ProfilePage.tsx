'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import type { PaymentView, PositionView, ProfileResponse } from '@app/shared';
import { buttonClass, Button } from '@/components/ui/Button';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { ArrowUpRight, CopyIcon, EditIcon, ExplorerIcon, ProofIcon, RescueIcon, TradeIcon, XIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, TierPill } from '@/components/ui/primitives';
import { Figure, IconBadge, Page, Tile, TileHead, type Tint } from '@/components/ui/tiles';
import { explorerAddress, explorerTx } from '@/lib/env';
import { cx, fmtDate, fmtPx, fmtSize, fmtUsd, fmtUsdCompact, shortAddr, toneOf } from '@/lib/format';
import { NobodyError, useProfile, useWalletCover } from '@/lib/keeper';
import { plural } from '@/lib/rules';
import { SOLANA_ADDRESS, useWallet } from '@/lib/wallet';
import { EditProfile } from './EditProfile';
import { Avatar, TradeFeed, profileHref } from './parts';
import { UserSearch } from './UserSearch';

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
      className="num inline-flex h-8 items-center gap-2 rounded-full bg-paper-750 px-3 text-[13px] text-ink-300 transition-colors hover:bg-paper-700 hover:text-ink-100"
    >
      <span className="hidden sm:inline">{shortAddr(address, 6, 6)}</span>
      <span className="sm:hidden">{shortAddr(address, 4, 4)}</span>
      {copied ? <span className="font-sans text-[12px] font-medium text-up">Copied</span> : <CopyIcon size={13} className="text-ink-500" />}
    </button>
  );
}

/** A small link out of the header: Solscan, X, the cover lookup. */
const chip =
  'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] text-ink-300 ring-1 ring-paper-700 transition-colors hover:bg-paper-750 hover:text-ink-100';

function Positions({ items }: { items: PositionView[] }) {
  return (
    <ul className="@container space-y-0.5">
      {items.map((p) => {
        const long = p.side === 'long';
        return (
          <li key={`${p.coin}:${p.margin}`}>
            <Link
              href={`/trade/${encodeURIComponent(p.coin)}`}
              title={`Open ${p.coin} on the terminal`}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 rounded-[16px] px-3 py-2.5 text-[13px] transition-colors hover:bg-paper-800 @xl:grid-cols-[minmax(0,1.3fr)_repeat(3,minmax(0,1fr))]"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <CoinLogo coin={p.coin} size={28} />
                <span className="min-w-0">
                  <span className="block truncate">
                    <span className="font-semibold text-ink-100">{p.coin}</span>{' '}
                    <span className={cx('font-medium', long ? 'text-up' : 'text-down')}>
                      {long ? 'Long' : 'Short'}
                      {p.leverage != null && ` ${p.leverage}×`}
                    </span>
                  </span>
                  <span className="num block truncate text-[12px] text-ink-500">
                    {fmtSize(p.size)} · {p.margin}
                  </span>
                </span>
              </span>
              <span className="text-right @xl:text-left">
                <span className="num block text-ink-100">{fmtUsd(p.valueUsd)}</span>
                <span className="block text-[12px] text-ink-500">value</span>
              </span>
              <span className="hidden @xl:block">
                <span className="num block text-ink-300">
                  {fmtPx(p.entryPx)} <span className="text-ink-500">→</span> {fmtPx(p.markPx)}
                </span>
                <span className="block text-[12px] text-ink-500">entry → mark</span>
              </span>
              <span className="hidden text-right @xl:block">
                <span className="num block text-down">{fmtPx(p.liqPx)}</span>
                <span className="block text-[12px] text-ink-500">liquidation</span>
              </span>
              {/* On a phone the prices go on a line of their own. */}
              <span className="num col-span-2 pl-[2.375rem] text-[12px] text-ink-500 @xl:hidden">
                Entry {fmtPx(p.entryPx)} · Mark {fmtPx(p.markPx)} · <span className="text-down">Liq. {fmtPx(p.liqPx)}</span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

const PAYMENT_STATUS: Record<PaymentView['status'], { label: string; tone: 'ok' | 'warn' | 'neutral' }> = {
  sent: { label: 'Paid', tone: 'ok' },
  pending: { label: 'On its way', tone: 'warn' },
  rehearsal: { label: 'Rehearsal', tone: 'neutral' },
};

function Payments({ items }: { items: PaymentView[] }) {
  return (
    <ul className="@container space-y-0.5">
      {items.map((p) => {
        const s = PAYMENT_STATUS[p.status];
        const rescue = p.kind === 'rescue';
        return (
          <li key={`${p.kind}:${p.id}`} className="flex items-center gap-3 rounded-[16px] px-3 py-2.5 text-[13px] transition-colors hover:bg-paper-800">
            <IconBadge tint={rescue ? 'iris' : 'mint'} size="sm">
              {rescue ? <RescueIcon size={14} /> : <ProofIcon size={14} />}
            </IconBadge>
            <span className="min-w-0 flex-1">
              <span className="block truncate">
                <span className={cx('font-medium', rescue ? 'text-brand-400' : 'text-up')}>{rescue ? 'Rescue' : 'Refund'}</span>
                {p.coin && <span className="ml-1.5 text-ink-300">{p.coin}</span>}
              </span>
              <span className="block text-[12px] text-ink-500">
                {fmtDate(p.ts)}
                <span className="@md:hidden"> · {s.label}</span>
              </span>
            </span>
            <span className="hidden @md:inline-flex">
              <Pill tone={s.tone} dot>
                {s.label}
              </Pill>
            </span>
            <span className="w-[6.5rem] shrink-0 text-right">
              <span className="num block font-medium text-ink-100">{fmtUsd(p.amountUsd)}</span>
              {p.txHash ? (
                <a
                  href={explorerTx(p.txHash)}
                  target="_blank"
                  rel="noreferrer"
                  title="Open the transaction on Solscan"
                  className="num inline-flex items-center gap-0.5 text-[12px] text-ink-500 underline decoration-paper-500 underline-offset-2 hover:text-ink-100"
                >
                  {shortAddr(p.txHash, 4, 4)}
                  <ArrowUpRight size={10} />
                </a>
              ) : (
                <span className="block text-[12px] text-ink-500">no transaction</span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** One tile of the stats: a figure, a word on it, and a tint for what kind of money it is. */
function Stat({
  label,
  value,
  sub,
  tint = 'white',
  tone,
  className,
  loading,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  tint?: Tint;
  tone?: string;
  className?: string;
  loading: boolean;
}) {
  return (
    <Tile tint={tint} className={className}>
      {loading ? (
        <div aria-busy="true">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="mt-3 h-7 w-28" />
        </div>
      ) : (
        <Figure label={label} value={value} sub={sub} valueClassName={tone} />
      )}
    </Tile>
  );
}

function Nobody({ id }: { id: string }) {
  return (
    <Page width="narrow">
      <Tile tint="sky" pad="lg" className="mx-auto mt-6 max-w-xl text-center">
        <IconBadge tint="white" size="lg" className="mx-auto">
          <ExplorerIcon size={20} />
        </IconBadge>
        <h1 className="mt-4 text-[22px] font-semibold tracking-[-0.02em] text-balance text-ink-100">Nobody is called “{id.slice(0, 44)}”</h1>
        <p className="mt-2 text-[14px] leading-relaxed text-sky-ink">
          No wallet has taken that name. Names can change, so a link to an old one stops working. Search again, or paste the wallet address: an address
          always opens.
        </p>
        <UserSearch size="lg" className="mt-6 text-left" />
        <Link href="/explorer" className={cx(buttonClass('ghost', 'sm'), 'mt-4')}>
          Find a trader
        </Link>
      </Tile>
    </Page>
  );
}

function Body({ data, address, mine }: { data: ProfileResponse | undefined; address: string; mine: boolean }) {
  const router = useRouter();
  const cover = useWalletCover(address);
  const [editing, setEditing] = useState(false);
  const p = data?.profile;
  const s = data?.stats;
  const positions = cover.data?.positions ?? [];
  const payments = data?.payments ?? [];
  const openValue = positions.reduce((n, x) => n + x.valueUsd, 0);

  return (
    <Page>
      <Link href="/explorer" className="inline-flex h-8 items-center rounded-full px-3 text-[13px] text-ink-500 transition-colors hover:bg-paper-750 hover:text-ink-200">
        ← Find a trader
      </Link>

      {/* who it is */}
      <Tile pad="lg" className="mt-3">
        <div className="flex flex-wrap items-start gap-5">
          <Avatar address={address} size={68} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
              <h1
                className={cx(
                  'min-w-0 truncate text-[26px] leading-tight font-semibold tracking-[-0.025em] text-ink-100 sm:text-[30px]',
                  !p?.username && 'num !tracking-normal',
                )}
              >
                {!data ? (
                  <Skeleton className="h-8 w-48" />
                ) : (
                  (p?.username ?? (
                    <>
                      <span className="sm:hidden">{shortAddr(address, 4, 4)}</span>
                      <span className="hidden sm:inline">{shortAddr(address, 6, 6)}</span>
                    </>
                  ))
                )}
              </h1>
              {mine && <Pill tone="brand">You</Pill>}
              {data?.tier && <TierPill tier={data.tier} />}
            </div>
            {p?.bio && <p className="mt-1.5 max-w-2xl text-[14.5px] leading-relaxed text-ink-300">{p.bio}</p>}
            {data && !p?.username && (
              <p className="mt-1.5 text-[14px] text-ink-500">{mine ? 'You have not picked a name yet.' : 'This wallet has not picked a name.'}</p>
            )}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <CopyAddress address={address} />
              <a href={explorerAddress(address)} target="_blank" rel="noreferrer" className={chip}>
                Solscan
                <ArrowUpRight size={11} />
              </a>
              {p?.x && (
                <a
                  href={`https://x.com/${encodeURIComponent(p.x)}`}
                  target="_blank"
                  rel="noreferrer nofollow"
                  title="The handle this wallet typed. Nobody checked that the account is theirs."
                  className={chip}
                >
                  <XIcon size={11} />@{p.x}
                </a>
              )}
              <Link href={`/rescue?address=${encodeURIComponent(address)}`} className={chip}>
                Cover
              </Link>
              {p?.createdAt != null && <span className="px-1 text-[12.5px] text-ink-500">Named {fmtDate(p.createdAt)}</span>}
            </div>
          </div>
          {mine && (
            <Button variant={p?.username ? 'secondary' : 'primary'} size="sm" onClick={() => setEditing(true)} disabled={!data}>
              <EditIcon size={13} />
              {p?.username ? 'Edit profile' : 'Pick a name'}
            </Button>
          )}
        </div>
      </Tile>

      {/* what it adds up to */}
      <div className="mt-3 grid grid-cols-2 gap-3 sm:mt-4 sm:gap-4 lg:grid-cols-12">
        <Tile className="col-span-2 flex flex-col lg:col-span-6 lg:row-span-2">
          {!s ? (
            <div aria-busy="true">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="mt-3 h-11 w-40" />
            </div>
          ) : (
            <Figure
              size="lg"
              label="Closed profit"
              value={fmtUsd(s.pnlUsd, { sign: true })}
              valueClassName={toneOf(s.pnlUsd, 2, 'text-ink-100')}
              sub="On trades closed, before fees and funding"
            />
          )}
          <div className="mt-auto grid grid-cols-2 gap-2.5 pt-6">
            <div className="rounded-[16px] bg-paper-750 px-4 py-3">
              <Figure size="sm" label="Volume" value={s ? fmtUsdCompact(s.volumeUsd) : '—'} sub="Opened and closed" />
            </div>
            <div className="rounded-[16px] bg-paper-750 px-4 py-3">
              <Figure
                size="sm"
                label="Trades seen"
                value={s ? s.trades.toLocaleString('en-US') : '—'}
                sub={s?.lastTradeAt != null ? `Last ${fmtDate(s.lastTradeAt)}` : 'None yet'}
              />
            </div>
          </div>
        </Tile>
        <Stat
          className="col-span-2 lg:col-span-6"
          tint="sky"
          loading={cover.isLoading}
          label={<span className="text-sky-ink">Open now</span>}
          value={cover.data ? plural(positions.length, 'position') : '—'}
          sub={positions.length ? `${fmtUsdCompact(openValue)} open` : 'No position'}
        />
        <Stat
          className="lg:col-span-3"
          tint="iris"
          loading={!s}
          label={<span className="text-iris-ink">Rescued</span>}
          value={s ? fmtUsd(s.rescuedUsd) : '—'}
          tone={s && s.rescuedUsd > 0 ? 'text-brand-400' : undefined}
          sub={s ? plural(s.rescues, 'rescue') : undefined}
        />
        <Stat
          className="lg:col-span-3"
          tint="mint"
          loading={!s}
          label={<span className="text-mint-ink">Refunded</span>}
          value={s ? fmtUsd(s.refundedUsd) : '—'}
          tone={s && s.refundedUsd > 0 ? 'text-up' : undefined}
          sub={s ? plural(s.liquidations, 'liquidation') : undefined}
        />
      </div>

      <div className="mt-3 grid gap-3 sm:mt-4 sm:gap-4 lg:grid-cols-12">
        <Tile as="section" pad="sm" aria-label="Open positions" className="lg:col-span-7">
          <TileHead
            className="px-2 pt-1 pb-3"
            title="Open positions"
            sub="As the keeper last saw them. Public at the exchange."
            icon={
              <IconBadge tint="sky" size="sm">
                <TradeIcon size={14} />
              </IconBadge>
            }
          />
          {cover.isLoading ? (
            <div className="space-y-2 p-1" aria-busy="true">
              <Skeleton className="h-12 w-full rounded-[16px]" />
              <Skeleton className="h-12 w-full rounded-[16px]" />
            </div>
          ) : cover.isError ? (
            <Empty title="Unavailable right now">The positions did not load. The page retries on its own.</Empty>
          ) : positions.length === 0 ? (
            <Empty title="Nothing open">This wallet has no open position on this terminal.</Empty>
          ) : (
            <Positions items={positions} />
          )}
        </Tile>

        <Tile as="section" pad="sm" aria-label="Paid by the pool" className="lg:col-span-5">
          <TileHead
            className="px-2 pt-1 pb-3"
            title="Paid by the pool"
            sub="Rescues and refunds sent to this wallet, each a Solana transaction."
            icon={
              <IconBadge tint="mint" size="sm">
                <ProofIcon size={14} />
              </IconBadge>
            }
          />
          {!data ? (
            <div className="space-y-2 p-1" aria-busy="true">
              <Skeleton className="h-12 w-full rounded-[16px]" />
            </div>
          ) : payments.length === 0 ? (
            <Empty title="Nothing yet">The pool has not paid this wallet.</Empty>
          ) : (
            <Payments items={payments} />
          )}
        </Tile>
      </div>

      <Tile as="section" pad="sm" aria-label="Trades" className="mt-3 sm:mt-4">
        <TileHead className="px-2 pt-1 pb-3" title="Trades" sub="Every change in this wallet’s positions that the keeper saw, newest first." />
        <TradeFeed key={address} address={address} empty="No trade recorded for this wallet yet. The record starts when the explorer was switched on." />
      </Tile>

      <Tile tint="sand" className="mt-3 sm:mt-4">
        <h2 className="text-[14.5px] font-semibold text-ink-100">How to read this page</h2>
        <div className="mt-2 grid gap-x-8 gap-y-2 text-[13.5px] leading-relaxed text-ink-400 md:grid-cols-2">
          <p>
            Trades happen on Orderly’s order book, not in Solana transactions, so a trade has no Solscan link. The keeper looks at every open position
            every few seconds and writes down what changed. Two quick trades between two looks show as one.
          </p>
          <p>
            A price with ≈ is the market price at that look, not the exact fill, so profit here is close but not exact, and leaves out fees and funding.
            Money the pool pays is on Solana: those rows link to Solscan.
          </p>
        </div>
      </Tile>

      {editing && mine && (
        <EditProfile
          address={address}
          current={p ?? null}
          onClose={() => setEditing(false)}
          onSaved={(d) => {
            setEditing(false);
            // The page lives under the name: move to the new one.
            router.replace(profileHref(d.username, address));
          }}
        />
      )}
    </Page>
  );
}

/** One wallet's page: who it is, what it has open, what it traded, and what the pool paid it. `id` is a name or an address. */
export function ProfilePage({ id }: { id: string }) {
  const { address: own } = useWallet();
  const isAddress = SOLANA_ADDRESS.test(id);
  const profile = useProfile(id);
  const address = isAddress ? id : profile.data?.profile.address;

  if (profile.error instanceof NobodyError) return <Nobody id={id} />;
  if (!address) {
    return (
      <Page>
        {profile.isError ? (
          <Tile>
            <Empty title="Unavailable right now">The profile did not load. The page retries on its own.</Empty>
          </Tile>
        ) : (
          <div className="space-y-4 pt-11" aria-busy="true">
            <Skeleton className="h-40 w-full rounded-tile" />
            <div className="grid gap-4 lg:grid-cols-2">
              <Skeleton className="h-32 rounded-tile" />
              <Skeleton className="h-32 rounded-tile" />
            </div>
          </div>
        )}
      </Page>
    );
  }
  // A Solana address is compared as it is written: its capitals are part of it.
  return <Body data={profile.data} address={address} mine={!!own && own === address} />;
}

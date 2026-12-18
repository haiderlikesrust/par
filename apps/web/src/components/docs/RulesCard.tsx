'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { BRAND } from '@app/shared';
import { ArrowUpRight, ProofIcon } from '@/components/ui/icons';
import { Pill } from '@/components/ui/primitives';
import { Figure, IconBadge, Tile } from '@/components/ui/tiles';
import { explorerAddress } from '@/lib/env';
import { cx, fmtUsdCompact, shortAddr } from '@/lib/format';
import { usePool } from '@/lib/keeper';
import { CopyButton } from './parts';
import type { Rules } from './rules';

const MODE_TEXT = { demo: 'Demo data', 'dry-run': 'Dry run', live: 'Live' } as const;

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-3 rounded-[14px] px-3 py-2">
      <dt className="text-[13px] text-ink-400">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1 text-[13.5px] text-ink-100">{children}</dd>
    </div>
  );
}

/** An address anyone can open on an explorer, and copy. */
function Address({ address }: { address: string }) {
  return (
    <>
      <a
        href={explorerAddress(address)}
        target="_blank"
        rel="noreferrer"
        className="mono inline-flex items-center gap-1 rounded-[8px] bg-paper-750 px-2 py-1 text-[12.5px] text-ink-200 transition-colors hover:text-brand-400"
      >
        {shortAddr(address)}
        <ArrowUpRight size={12} />
      </a>
      <CopyButton text={address} />
    </>
  );
}

/**
 * Where the numbers on the page come from, and the two addresses anyone can
 * use to check the pool without trusting this site.
 */
export function RulesCard({ r, className }: { r: Rules; className?: string }) {
  const { data: pool } = usePool();
  const total = pool ? pool.protection.balanceUsd + pool.refund.balanceUsd : null;

  return (
    <Tile pad="none" className={cx('p-5 sm:p-6', className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <IconBadge tint="iris" size="sm">
            <ProofIcon size={14} />
          </IconBadge>
          <div className="min-w-0">
            <h3 className="text-[14.5px] font-semibold text-ink-100">Rules in force</h3>
            <p role="status" className="mt-0.5 text-[12.5px] text-ink-500">
              {r.status === 'live'
                ? 'Read live from the keeper'
                : r.status === 'offline'
                  ? 'Keeper unreachable'
                  : 'Checking the keeper…'}
            </p>
          </div>
        </div>
        {r.prelaunch ? (
          <Pill tone="warn" dot>
            Waiting for launch
          </Pill>
        ) : r.mode ? (
          <Pill tone={r.mode === 'live' ? 'ok' : 'warn'} dot>
            {MODE_TEXT[r.mode]}
          </Pill>
        ) : null}
      </div>

      <div className="mt-5 grid gap-4 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)]">
        <Link
          href="/rescue"
          className="relative rounded-[18px] bg-iris p-4 ring-1 ring-transparent transition-shadow hover:ring-brand/30"
        >
          <ArrowUpRight size={14} className="absolute top-4 right-4 text-iris-ink" />
          <Figure
            label={<span className="text-iris-ink">In the pools</span>}
            value={total == null ? '—' : fmtUsdCompact(total)}
            sub="Rescues and refunds together"
          />
        </Link>

        <dl className="rounded-[18px] bg-paper-800 p-1">
          <Item label="Network">{r.network === 'testnet' ? 'Testnet' : 'Mainnet'}</Item>
          <Item label="Payout wallet">
            {r.payoutAddress ? <Address address={r.payoutAddress} /> : <span className="text-ink-500">Published at launch</span>}
          </Item>
          <Item label={BRAND.cashtag}>
            {r.tokenAddress ? <Address address={r.tokenAddress} /> : <span className="text-ink-500">Not launched yet</span>}
          </Item>
        </dl>
      </div>

      <p className="mt-4 text-[12.5px] leading-relaxed text-ink-500">
        {r.status === 'offline'
          ? 'The rules on this page are the built-in rule set. The keeper may be running different ones.'
          : r.mode === 'demo'
            ? 'The rules are read from the keeper. Pool figures are samples, and no real funds are involved yet.'
            : r.prelaunch
              ? 'The rules are read from the keeper and the pool figure is real. Nothing is covered until the token launches.'
              : 'The rules on this page are read from the keeper’s configuration, so they match what the keeper is doing.'}
      </p>
    </Tile>
  );
}

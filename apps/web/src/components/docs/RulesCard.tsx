'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { ArrowUpRight } from '@/components/ui/icons';
import { HL_APP_URL, MONTRA_URL } from '@/lib/env';
import { cx, fmtUsdCompact, shortAddr } from '@/lib/format';
import { usePool } from '@/lib/keeper';
import { CopyButton } from './parts';
import type { Rules } from './rules';

const MODE_TEXT = { demo: 'Demo data', 'dry-run': 'Dry run', live: 'Live' } as const;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <dt className="text-[13px] text-fog-400">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1 text-[13px] text-fog-100">{children}</dd>
    </div>
  );
}

/**
 * Where the numbers on the page come from, and the two addresses anyone can
 * use to check the pool without trusting this site.
 */
export function RulesCard({ r, className }: { r: Rules; className?: string }) {
  const { data: pool } = usePool();
  const total = pool ? pool.protection.balanceUsd + pool.refund.balanceUsd : null;
  const extLink = 'num inline-flex items-center gap-1 hover:text-lime';

  return (
    <div className={cx('rounded-lg border border-ink-700 bg-ink-850', className)}>
      <div className="border-b border-ink-700 px-4 py-3.5">
        <div className="eyebrow">Rules in force</div>
        <div className="mt-2 flex items-center gap-2 text-[13px] text-fog-100" role="status">
          <span
            aria-hidden="true"
            className={cx(
              'h-1.5 w-1.5 rounded-full',
              r.status === 'live' ? 'bg-lime' : r.status === 'offline' ? 'bg-warn' : 'animate-pulse-soft bg-fog-500',
            )}
          />
          {r.status === 'live'
            ? 'Read live from the keeper'
            : r.status === 'offline'
              ? 'Keeper unreachable'
              : 'Checking the keeper…'}
        </div>
      </div>

      <dl className="divide-y divide-ink-700/70 px-4">
        <Row label="Mode">
          {r.prelaunch ? (
            <span className="text-warn">Waiting for launch</span>
          ) : r.mode ? (
            <span className={r.mode === 'live' ? 'text-lime' : 'text-warn'}>{MODE_TEXT[r.mode]}</span>
          ) : (
            <span className="text-fog-500">—</span>
          )}
        </Row>
        <Row label="Network">{r.network === 'testnet' ? 'Testnet' : 'Mainnet'}</Row>
        <Row label="In the pools">
          {total == null ? (
            <span className="text-fog-500">—</span>
          ) : (
            <Link href="/shield" className="num hover:text-lime">
              {fmtUsdCompact(total)}
            </Link>
          )}
        </Row>
        <Row label="Payout wallet">
          {r.payoutAddress ? (
            <>
              <a
                href={`${HL_APP_URL}/explorer/address/${r.payoutAddress}`}
                target="_blank"
                rel="noreferrer"
                className={extLink}
              >
                {shortAddr(r.payoutAddress)}
                <ArrowUpRight size={12} />
              </a>
              <CopyButton text={r.payoutAddress} />
            </>
          ) : (
            <span className="text-fog-500">Published at launch</span>
          )}
        </Row>
        <Row label="$PARRY">
          {r.tokenAddress ? (
            <>
              <a href={`${MONTRA_URL}/token/${r.tokenAddress}`} target="_blank" rel="noreferrer" className={extLink}>
                {shortAddr(r.tokenAddress)}
                <ArrowUpRight size={12} />
              </a>
              <CopyButton text={r.tokenAddress} />
            </>
          ) : (
            <span className="text-fog-500">Not launched yet</span>
          )}
        </Row>
      </dl>

      <p className="border-t border-ink-700 px-4 py-3.5 text-xs leading-relaxed text-fog-500">
        {r.status === 'offline'
          ? 'The numbers on this page are the built-in rule set. The keeper may be running different ones.'
          : r.mode === 'demo'
            ? 'The rules are read from the keeper. Pool figures are samples: no real funds are involved until the token launches.'
            : r.prelaunch
              ? 'The rules are read from the keeper and the pool figure is real. Nothing is covered until the token launches.'
              : 'Every number on this page is read from the keeper’s configuration, so it matches what the keeper is doing.'}
      </p>
    </div>
  );
}

'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { BRAND } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { Button } from '@/components/ui/Button';
import { ProofIcon, QueueIcon, RescueIcon } from '@/components/ui/icons';
import { IconBadge, Page, PageHeader, SectionTitle, Tile, TileHead } from '@/components/ui/tiles';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { cx } from '@/lib/format';
import { SOLANA_ADDRESS, useWallet } from '@/lib/wallet';
import { PoolPanel } from './PoolPanel';
import { ActivityFeed, RescueFeed } from './PoolFeeds';
import { Rules } from './PoolRules';
import { MODE_NOTE } from './parts';
import { YourCover } from './YourCover';

/**
 * Looks up any wallet's cover. A Solana address is base58, where capitals
 * matter: it is passed on exactly as typed.
 */
function Lookup({ compact }: { compact?: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState('');
  const typed = value.trim();
  const valid = SOLANA_ADDRESS.test(typed);
  return (
    <form
      className={cx('flex gap-2', compact ? 'w-full sm:w-auto' : 'w-full max-w-lg')}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) router.push(`/rescue?address=${encodeURIComponent(typed)}`);
      }}
    >
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={compact ? 'Check another wallet' : 'Any Solana wallet address'}
        aria-label="Wallet address to check"
        aria-invalid={typed.length > 0 && !valid}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className={cx(
          'num h-10 min-w-0 flex-1 rounded-full border border-paper-700/80 bg-paper-850 px-4 text-[13px] text-ink-100 shadow-soft outline-none placeholder:font-sans placeholder:text-ink-500 focus:border-brand/50 focus:ring-4 focus:ring-brand/10 aria-[invalid=true]:border-down/40',
          compact && 'sm:w-72',
        )}
      />
      <Button type="submit" variant="secondary" disabled={!valid}>
        Check
      </Button>
    </form>
  );
}

/** Before a wallet is known: connect one or paste one, and what cover does in three lines. */
function CheckWallet() {
  return (
    <div className="grid gap-3 sm:gap-4 lg:grid-cols-12">
      <Tile as="section" aria-label="Check a wallet" tint="iris" pad="lg" className="lg:col-span-7">
        <h2 className="text-[22px] leading-tight font-semibold tracking-[-0.02em] text-ink-100 sm:text-[24px]">
          See whether a wallet is covered.
        </h2>
        <p className="mt-2 max-w-lg text-[14px] leading-relaxed text-ink-300">
          Connect the Solana wallet that holds your {BRAND.cashtag}, or paste any address. Cover follows the balance:
          there is nothing to stake and nothing to claim.
        </p>
        <div className="mt-6">
          <ConnectButton size="lg" />
        </div>
        <div className="mt-6 flex items-center gap-3 text-[12px] font-medium text-iris-ink">
          <span>or paste an address</span>
          <span aria-hidden="true" className="h-px flex-1 bg-iris-ink/15" />
        </div>
        <div className="mt-3">
          <Lookup />
        </div>
      </Tile>

      <Tile as="section" aria-label="What cover does" className="lg:col-span-5">
        <TileHead title="What cover does" />
        <ul className="-mx-3 mt-3 space-y-1">
          {[
            {
              tint: 'iris' as const,
              icon: <RescueIcon size={16} />,
              title: 'A top-up before liquidation',
              body: 'Margin is sent when a covered position runs close to liquidation. It is best effort.',
            },
            {
              tint: 'peach' as const,
              icon: <QueueIcon size={16} />,
              title: 'A refund if it is not enough',
              body: 'A covered loss joins a line and is paid back from fees as they arrive.',
            },
            {
              tint: 'mint' as const,
              icon: <ProofIcon size={16} />,
              title: 'Every payment is public',
              body: 'Each rescue and refund is a Solana transaction anyone can open.',
            },
          ].map((item) => (
            <li key={item.title} className="flex items-start gap-3 rounded-[16px] px-3 py-2.5">
              <IconBadge tint={item.tint}>{item.icon}</IconBadge>
              <div className="min-w-0">
                <div className="text-[14px] font-medium text-ink-100">{item.title}</div>
                <p className="mt-0.5 text-[13px] leading-relaxed text-ink-500">{item.body}</p>
              </div>
            </li>
          ))}
        </ul>
      </Tile>
    </div>
  );
}

export function RescueView() {
  const search = useSearchParams();
  const { address: connected } = useWallet();
  const param = search.get('address')?.trim();
  const looked = param && SOLANA_ADDRESS.test(param) ? param : undefined;
  const address = looked ?? connected;
  const isOwn = !!address && address === connected;

  return (
    <Page>
      <PageHeader
        icon={
          <IconBadge tint="iris" size="lg">
            <RescueIcon size={20} />
          </IconBadge>
        }
        title="Rescue"
        description="Check whether a wallet is covered, and see what the pool holds."
        actions={address ? <Lookup compact /> : undefined}
      />
      <ModeNote className={MODE_NOTE} />

      {address ? <YourCover address={address} isOwn={isOwn} /> : <CheckWallet />}

      <SectionTitle
        title="The pool"
        sub="USDC in one public Solana wallet. It grows when trading fees are claimed and swapped to USDC, and it only ever spends what it has received. Every payment out of it is a transaction anyone can look up."
      />
      <PoolPanel />

      <div className="mt-3 grid gap-3 sm:mt-4 sm:gap-4 lg:grid-cols-12">
        <RescueFeed className="lg:col-span-7" />
        <ActivityFeed className="lg:col-span-5" />
      </div>
      <Rules className="mt-3 sm:mt-4" />
    </Page>
  );
}

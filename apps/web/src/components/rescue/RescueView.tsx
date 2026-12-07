'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { BRAND } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { Button } from '@/components/ui/Button';
import { RescueIcon } from '@/components/ui/icons';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { SOLANA_ADDRESS, useWallet } from '@/lib/wallet';
import { ActivityFeed, PoolPanel, RescueFeed, Rules } from './PoolPanel';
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
      className={compact ? 'flex w-full gap-2 sm:w-auto' : 'mt-5 flex max-w-lg gap-2'}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) router.push(`/rescue?address=${encodeURIComponent(typed)}`);
      }}
    >
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="Any Solana wallet address"
        aria-label="Wallet address to check"
        aria-invalid={typed.length > 0 && !valid}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className={
          'num h-10 min-w-0 flex-1 rounded-sm border border-deep-600 bg-deep-900 px-3 text-[13px] text-chalk-100 outline-none placeholder:text-chalk-500 focus:border-signal/60 ' +
          (compact ? 'sm:w-72' : '')
        }
      />
      <Button type="submit" variant="secondary" disabled={!valid}>
        Check
      </Button>
    </form>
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
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <header className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <div className="eyebrow flex items-center gap-2.5 text-signal">
              <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
              Rescue
            </div>
            <h1 className="display mt-3 text-4xl text-chalk-100 sm:text-5xl">Your cover, the pool, the proof.</h1>
          </div>
          {address && <Lookup compact />}
        </header>
        <ModeNote className="mt-6 rounded-lg bg-warn/10 px-4 py-3 text-[13px] text-warn" />

        <div className="mt-8">
          {address ? (
            <YourCover address={address} isOwn={isOwn} />
          ) : (
            <section className="plate relative overflow-hidden p-8 sm:p-10">
              {/* a lifebuoy, large and faint, where the panel would otherwise be empty */}
              <div aria-hidden="true" className="pointer-events-none absolute top-1/2 right-[6%] hidden -translate-y-1/2 lg:block">
                <div
                  className="absolute inset-[-30%] rounded-full blur-3xl"
                  style={{ background: 'radial-gradient(closest-side, rgb(255 90 31 / 0.1), transparent)' }}
                />
                <RescueIcon size={250} strokeWidth={0.32} className="relative text-signal/45" />
              </div>
              <div className="relative">
                <h2 className="display max-w-xl text-2xl text-chalk-100 sm:text-3xl">See whether a wallet is covered.</h2>
                <p className="mt-4 max-w-xl text-sm leading-relaxed text-chalk-400">
                  Connect the Solana wallet that holds your {BRAND.cashtag}, or paste any address. Cover follows the
                  balance: there is nothing to stake and nothing to claim.
                </p>
                <div className="mt-6">
                  <ConnectButton size="lg" />
                </div>
                <Lookup />
              </div>
            </section>
          )}
        </div>

        <h2 className="display mt-16 text-2xl text-chalk-100">The pool</h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-chalk-400">
          USDC in one public Solana wallet. It grows when trading fees are claimed and swapped to USDC, and it only
          ever spends what it has received. Every payment out of it is a transaction anyone can look up.
        </p>
        <div className="mt-6 space-y-4">
          <PoolPanel />
          {/* Side by side only where the rescue table has room for all its columns. */}
          <div className="grid gap-4 xl:grid-cols-[1.4fr_1fr]">
            <RescueFeed />
            <ActivityFeed />
          </div>
          <Rules />
        </div>
      </main>
    </div>
  );
}

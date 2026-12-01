'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { useWallet } from '@/lib/wallet';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { ShieldIcon } from '@/components/ui/icons';
import { Button } from '@/components/ui/Button';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { ActivityFeed, PoolPanel, RescueFeed, Rules } from './PoolPanel';
import { YourCover } from './YourCover';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function Lookup({ compact }: { compact?: boolean }) {
  const router = useRouter();
  const [value, setValue] = useState('');
  const valid = ADDRESS.test(value.trim());
  return (
    <form
      className={compact ? 'flex gap-2' : 'mt-5 flex max-w-lg gap-2'}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) router.push(`/shield?address=${value.trim().toLowerCase()}`);
      }}
    >
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="0x… any wallet address"
        aria-label="Wallet address to check"
        spellCheck={false}
        className="num h-10 min-w-0 flex-1 rounded-md border border-ink-600 bg-ink-900 px-3 text-[13px] text-fog-100 outline-none placeholder:text-fog-500 focus:border-lime/60"
      />
      <Button type="submit" variant="secondary" disabled={!valid}>
        Check
      </Button>
    </form>
  );
}

export function ShieldView() {
  const search = useSearchParams();
  const { address: connected } = useWallet();
  const param = search.get('address');
  const looked = param && ADDRESS.test(param) ? param.toLowerCase() : undefined;
  const address = looked ?? connected?.toLowerCase();
  const isOwn = !!address && address === connected?.toLowerCase();

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <header className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <div className="eyebrow flex items-center gap-2.5 text-lime">
              <span aria-hidden="true" className="h-px w-6 bg-lime/60" />
              Shield
            </div>
            <h1 className="display mt-3 text-5xl text-fog-100 sm:text-6xl">Your cover, the pool, the proof.</h1>
          </div>
          {address && <Lookup compact />}
        </header>
        <ModeNote className="mt-6 rounded-md border border-warn/30 bg-warn-900 px-4 py-3 text-[13px] text-warn" />

        <div className="mt-8">
          {address ? (
            <YourCover address={address} isOwn={isOwn} />
          ) : (
            <section className="panel relative overflow-hidden p-8 sm:p-10">
              <div
                aria-hidden="true"
                className="grid-bg pointer-events-none absolute inset-0 [mask-image:linear-gradient(to_left,black,transparent_70%)]"
              />
              {/* the shield itself, large and faint, where the panel would otherwise be empty */}
              <div aria-hidden="true" className="pointer-events-none absolute top-1/2 right-[6%] hidden -translate-y-1/2 lg:block">
                <div
                  className="absolute inset-[-30%] rounded-full blur-3xl"
                  style={{ background: 'radial-gradient(closest-side, rgb(200 255 46 / 0.16), transparent)' }}
                />
                <ShieldIcon size={250} strokeWidth={0.32} className="relative text-lime/60" />
              </div>
              <div className="relative">
                <h2 className="display max-w-xl text-3xl text-fog-100 sm:text-4xl">See whether a wallet is shielded.</h2>
                <p className="mt-4 max-w-xl text-sm leading-relaxed text-fog-400">
                  Connect the wallet that holds your $PARRY, or paste any address. Cover follows the balance: there is
                  nothing to stake and nothing to claim.
                </p>
                <div className="mt-6">
                  <ConnectButton size="lg" />
                </div>
                <Lookup />
              </div>
            </section>
          )}
        </div>

        <h2 className="display mt-16 text-3xl text-fog-100">The pool</h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-fog-400">
          USDC held on Hyperliquid in a public payout wallet. It grows when creator fees are claimed and converted, and
          it only ever spends what it has received.
        </p>
        <div className="mt-6 space-y-4">
          <PoolPanel />
          <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
            <RescueFeed />
            <ActivityFeed />
          </div>
          <Rules />
        </div>
      </main>
    </div>
  );
}

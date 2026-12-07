'use client';

import dynamic from 'next/dynamic';
import type { ReactNode } from 'react';
import { BRAND } from '@app/shared';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { Pill, Skeleton } from '@/components/ui/primitives';
import { ConnectButton } from '@/components/wallet/ConnectButton';
import { COLLECTOR_ADDRESS, IS_TESTNET } from '@/lib/env';
import { shortAddr } from '@/lib/format';
import { useWallet } from '@/lib/wallet';

/*
 * The console pulls in Meteora's toolkit, which is large. It is fetched only
 * once the right wallet is connected, so nobody else downloads it.
 */
const LaunchConsole = dynamic(() => import('./LaunchConsole').then((m) => m.LaunchConsole), {
  ssr: false,
  loading: () => <Skeleton className="h-64 w-full" />,
});

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="panel mt-8 max-w-xl p-6">
      <div className="text-base font-medium text-chalk-100">{title}</div>
      <div className="mt-2 text-sm leading-relaxed text-chalk-400">{children}</div>
    </div>
  );
}

/**
 * Opens the launch console for the collector wallet and for nobody else.
 *
 * This check runs in the visitor's browser, so it decides what is SHOWN, not
 * what is possible: the page has no secret to guard, and every action on it is
 * a transaction the connected wallet must approve and pay for itself.
 */
export function LaunchGate() {
  const { address, connecting } = useWallet();
  const shut = !COLLECTOR_ADDRESS && !IS_TESTNET;
  const allowed = !!address && (COLLECTOR_ADDRESS ? address === COLLECTOR_ADDRESS : IS_TESTNET);

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-4xl px-5 pt-12 pb-24">
        <div className="eyebrow flex items-center gap-2.5 text-signal">
          <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
          Admin
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <h1 className="display text-4xl text-chalk-100 sm:text-5xl">Launch {BRAND.cashtag}</h1>
          <Pill tone={IS_TESTNET ? 'warn' : 'signal'} dot>
            {IS_TESTNET ? 'Devnet: a rehearsal' : 'Mainnet: real money'}
          </Pill>
        </div>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-chalk-400">
          Two steps, each one transaction your wallet approves: set the bonding curve on Meteora, then launch
          the coin on it, with your first buy in the same transaction. The 3% fee is taken in SOL. Every
          transaction is simulated first and is only shown to your wallet if the simulation succeeds.
        </p>

        {shut ? (
          <Notice title="This page is shut">
            No collector wallet is set for this build. Set <span className="num text-chalk-200">NEXT_PUBLIC_COLLECTOR_ADDRESS</span>{' '}
            in the web app&rsquo;s build arguments to the collector wallet&rsquo;s public address and redeploy.
          </Notice>
        ) : !address ? (
          <Notice title={connecting ? 'Looking for your wallet…' : 'Connect the collector wallet'}>
            <p>
              This page opens only for{' '}
              {COLLECTOR_ADDRESS ? <span className="num text-chalk-200">{shortAddr(COLLECTOR_ADDRESS)}</span> : 'a connected wallet (any wallet, on the test network)'}
              .
            </p>
            <div className="mt-4">
              <ConnectButton size="md" />
            </div>
          </Notice>
        ) : !allowed ? (
          <Notice title="This is not the collector wallet">
            <p>
              You are connected as <span className="num text-chalk-200">{shortAddr(address)}</span>. This page opens only for{' '}
              <span className="num text-chalk-200">{shortAddr(COLLECTOR_ADDRESS)}</span>. Switch to that wallet in your wallet app.
            </p>
            <div className="mt-4">
              <ConnectButton size="md" />
            </div>
          </Notice>
        ) : (
          <LaunchConsole address={address} />
        )}
      </main>
    </div>
  );
}

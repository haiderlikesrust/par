'use client';

import type { WalletError } from '@solana/wallet-adapter-base';
import { ConnectionProvider, WalletProvider } from '@solana/wallet-adapter-react';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { SOLANA_RPC } from '@/lib/env';

/*
 * This file is loaded by every page, so it must stay light: the Solana wallet
 * layer and nothing else. Orderly's SDK is several times its size and lives in
 * OrderlyProviders.tsx, which only the trading screen loads.
 */

interface WalletErrorState {
  error: string | null;
  clear: () => void;
}

const WalletErrorContext = createContext<WalletErrorState>({ error: null, clear: () => undefined });

/** What the wallet last said went wrong, in its own words, for the connect dialog. */
export const useWalletError = (): WalletErrorState => useContext(WalletErrorContext);

/** A wallet's error, as one plain sentence. */
function explain(e: WalletError): string {
  if (e.name === 'WalletNotReadyError') return 'That wallet is not installed in this browser.';
  if (e.name === 'WalletConnectionError' || e.name === 'WalletWindowClosedError') {
    return 'The wallet did not connect. If you closed its window, try again.';
  }
  const first = (e.message || e.error?.message || '').split('\n')[0]?.trim();
  return first || 'The wallet refused the request.';
}

/**
 * The Solana wallet layer, around the whole site: the header's connect
 * button lives on every page. Wallets that follow the wallet standard
 * (Phantom, Solflare, Backpack and others) are found by themselves, so none
 * is listed here.
 */
export function WalletProviders({ children }: { children: ReactNode }) {
  const [error, setError] = useState<string | null>(null);
  const clear = useCallback(() => setError(null), []);
  const onError = useCallback((e: WalletError) => setError(explain(e)), []);
  const errorState = useMemo(() => ({ error, clear }), [error, clear]);

  return (
    <ConnectionProvider endpoint={SOLANA_RPC}>
      <WalletProvider wallets={[]} autoConnect onError={onError}>
        <WalletErrorContext.Provider value={errorState}>{children}</WalletErrorContext.Provider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

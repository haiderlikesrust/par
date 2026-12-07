'use client';

import { useWallet as useSolanaWallet } from '@solana/wallet-adapter-react';
import { useMounted } from './hooks';

/**
 * The connected Solana wallet, reported only once the page has hydrated.
 *
 * A wallet can reconnect before a late part of the page hydrates; reading
 * it directly there would render something the server never sent.
 *
 * The address is the wallet's public key in base58. Its capitals matter:
 * never lower-case it.
 */
export function useWallet() {
  const mounted = useMounted();
  const w = useSolanaWallet();
  const address = mounted && w.connected && w.publicKey ? w.publicKey.toBase58() : undefined;
  return {
    address,
    isConnected: !!address,
    /** True while a wallet is being asked to connect, or is reconnecting on load. */
    connecting: !mounted || w.connecting,
    walletName: mounted ? w.wallet?.adapter.name : undefined,
    walletIcon: mounted ? w.wallet?.adapter.icon : undefined,
  };
}

/** A Solana address: 32 bytes in base58, which is 32 to 44 characters. */
export const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

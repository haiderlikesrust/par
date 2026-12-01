'use client';

import { useConnection } from 'wagmi';
import { useMounted } from './hooks';

/**
 * The connected wallet, reported only once the page has hydrated.
 *
 * A wallet can reconnect before a late part of the page hydrates; reading
 * it directly there would render something the server never sent.
 */
export function useWallet() {
  const mounted = useMounted();
  const connection = useConnection();
  return {
    address: mounted ? connection.address : undefined,
    connector: mounted ? connection.connector : undefined,
    isConnected: mounted && connection.isConnected,
  };
}

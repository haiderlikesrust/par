'use client';

import {
  HttpTransport,
  InfoClient,
  SubscriptionClient,
  WebSocketTransport,
} from '@nktkas/hyperliquid';
import { useEffect, type DependencyList } from 'react';
import { IS_TESTNET } from '../env';

/** One HTTP transport and one WebSocket for the whole tab. */
let http: HttpTransport | undefined;
let infoClient: InfoClient | undefined;
let subsClient: SubscriptionClient | undefined;

export function httpTransport(): HttpTransport {
  return (http ??= new HttpTransport({ isTestnet: IS_TESTNET }));
}

export function info(): InfoClient {
  return (infoClient ??= new InfoClient({ transport: httpTransport() }));
}

export function subs(): SubscriptionClient {
  if (!subsClient) {
    const ws = new WebSocketTransport({ isTestnet: IS_TESTNET, resubscribe: true });
    subsClient = new SubscriptionClient({ transport: ws });
  }
  return subsClient;
}

interface Unsubscribable {
  unsubscribe(): Promise<void>;
}

/**
 * Subscribes on mount and unsubscribes on unmount or when deps change,
 * including the case where the component goes away before the socket answers.
 */
export function useHlSubscription(
  subscribe: () => Promise<Unsubscribable> | null,
  deps: DependencyList,
): void {
  useEffect(() => {
    let cancelled = false;
    let sub: Unsubscribable | undefined;
    const pending = subscribe();
    if (!pending) return;
    pending
      .then((s) => {
        if (cancelled) void s.unsubscribe().catch(() => undefined);
        else sub = s;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      void sub?.unsubscribe().catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export const n = (v: string | number | null | undefined): number => {
  const x = v == null ? NaN : Number(v);
  return Number.isFinite(x) ? x : 0;
};

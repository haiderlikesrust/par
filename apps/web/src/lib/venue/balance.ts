'use client';

import { useAccount, useBalanceTopic, useSWRConfig, useWalletTopic } from '@orderly.network/hooks';
import { useCallback, useEffect, useRef } from 'react';

/**
 * Keeps the trading balance on screen true.
 *
 * Orderly's SDK is told about every change to a balance, and applies the news
 * only to a token the account already lists. A new account lists nothing, so
 * the news of its first deposit is dropped, and the screen would say $0 until
 * the page was reloaded. The cure is to ask Orderly for the whole list again:
 * whenever it says money moved, often for a while after the user sends some,
 * and now and then regardless.
 *
 * Asking again goes through the SDK's own question (same name, same account),
 * so every part of the screen that shows a balance gets the answer.
 */

/** The SDK's name for "what does this account hold?". */
const HOLDING = '/v1/client/holding';

const AT_MOST_EVERY_MS = 2_000;
const TICK_MS = 5_000;
const HURRIED_EVERY_MS = 5_000;
const IDLE_EVERY_MS = 45_000;

let hurryUntil = 0;

/** Call when money is known to be on its way, such as right after a deposit is sent. */
export function expectBalanceChange(forMs = 180_000): void {
  hurryUntil = Date.now() + forMs;
}

export function useBalanceRefresh(): void {
  const { state } = useAccount();
  const { mutate } = useSWRConfig();
  const accountId = state.accountId;
  const last = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(() => {
    if (!accountId) return;
    const run = () => {
      pending.current = null;
      last.current = Date.now();
      void mutate([HOLDING, accountId]);
    };
    const wait = last.current + AT_MOST_EVERY_MS - Date.now();
    if (wait <= 0) run();
    else if (!pending.current) pending.current = setTimeout(run, wait);
  }, [accountId, mutate]);

  useBalanceTopic({ onMessage: refresh });
  useWalletTopic({ onMessage: refresh });

  useEffect(() => {
    if (!accountId) return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const every = Date.now() < hurryUntil ? HURRIED_EVERY_MS : IDLE_EVERY_MS;
      if (Date.now() - last.current >= every) refresh();
    }, TICK_MS);
    return () => {
      clearInterval(id);
      if (pending.current) {
        clearTimeout(pending.current);
        pending.current = null;
      }
    };
  }, [accountId, refresh]);
}

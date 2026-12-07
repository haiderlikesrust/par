'use client';

import { useAccount } from '@orderly.network/hooks';
import { AccountStatusEnum } from '@orderly.network/types';
import { useCallback, useEffect, useState } from 'react';
import { BROKER_ID } from '@/lib/env';
import { useWallet } from '@/lib/wallet';
import { explainError } from './errors';

/**
 * Where a visitor stands between "just arrived" and "can place an order".
 *
 * - `no-wallet`: nothing connected.
 * - `checking`: a wallet is connected and Orderly is being asked about it.
 * - `no-account`: the wallet has no trading account with this front end yet.
 * - `no-key`: it has an account, but this browser holds no trading key for it.
 * - `ready`: orders can be placed.
 */
export type AccountStage = 'no-wallet' | 'checking' | 'no-account' | 'no-key' | 'ready';

export interface TradingAccount {
  stage: AccountStage;
  address: string | undefined;
  /** Orderly's id for the account: worked out from the wallet address and this front end's id. */
  accountId: string | undefined;
  /** True when `checking` has gone on long enough that something is probably wrong. */
  slow: boolean;
  /** Opens the account if there is none, then creates the trading key. One or two wallet signatures, no fee. */
  enable: () => Promise<boolean>;
  enabling: boolean;
  error: string | null;
  clearError: () => void;
}

/** How long a key made here lasts. The wallet signs for it once; after that orders need no popup. */
export const TRADING_KEY_DAYS = 365;

export function useTradingAccount(): TradingAccount {
  const { address, connecting } = useWallet();
  const { account, state, createAccount, createOrderlyKey } = useAccount();
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  let stage: AccountStage;
  if (!address) stage = connecting ? 'checking' : 'no-wallet';
  else if (state.validating) stage = 'checking';
  else if (state.status === AccountStatusEnum.EnableTrading) stage = 'ready';
  else if (state.status === AccountStatusEnum.SignedIn || state.status === AccountStatusEnum.DisabledTrading) {
    stage = 'no-key';
  } else if (state.status === AccountStatusEnum.NotSignedIn) stage = 'no-account';
  else stage = 'checking';

  // "Checking" that never ends is a request that failed quietly. Say so rather than spin for ever.
  const [slowFor, setSlowFor] = useState<string | null>(null);
  const checkingKey = stage === 'checking' && address ? address : null;
  useEffect(() => {
    if (!checkingKey) return;
    const id = setTimeout(() => setSlowFor(checkingKey), 12_000);
    return () => clearTimeout(id);
  }, [checkingKey]);
  const slow = checkingKey != null && slowFor === checkingKey;

  const enable = useCallback(async (): Promise<boolean> => {
    // Built without our id at Orderly (it has no default on mainnet): there is no account to open,
    // so say that before the wallet is asked to sign anything.
    if (!BROKER_ID) {
      setError('Trading has not opened yet. Prices and markets are live; accounts open at launch.');
      return false;
    }
    setEnabling(true);
    setError(null);
    try {
      // Read from the account itself, not from this render: the first step changes it.
      if (account.stateValue.status < AccountStatusEnum.SignedIn) {
        try {
          await createAccount();
        } catch (e) {
          // An account that turns out to exist already is not a failure: carry on to the key.
          if (!/already exist/i.test(explainError(e, ''))) throw e;
        }
      }
      await createOrderlyKey(true);
      return true;
    } catch (e) {
      setError(explainError(e, 'Trading could not be enabled. Please try again.'));
      return false;
    } finally {
      setEnabling(false);
    }
  }, [account, createAccount, createOrderlyKey]);

  const clearError = useCallback(() => setError(null), []);

  return {
    stage,
    address,
    accountId: address && state.accountId ? state.accountId : undefined,
    slow,
    enable,
    enabling,
    error,
    clearError,
  };
}

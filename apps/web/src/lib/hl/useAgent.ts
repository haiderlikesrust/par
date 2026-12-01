'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import type { EIP1193Provider } from 'viem';
import { useWallet } from '../wallet';
import {
  approveBuilder,
  approveNewAgent,
  clearAgent,
  explainError,
  isAgentActive,
  isBuilderApproved,
  loadAgent,
  type StoredAgent,
} from './agent';

export interface TradingSession {
  address: `0x${string}` | undefined;
  /** The approved agent, or null if trading is not enabled yet. */
  agent: StoredAgent | null;
  builderApproved: boolean;
  checking: boolean;
  enabling: boolean;
  error: string | null;
  /** Asks the wallet to approve a new agent (and the builder fee, if one is set). */
  enable: () => Promise<StoredAgent | null>;
  disable: () => void;
}

/** Whether this browser can sign orders for the connected wallet, and how to make it so. */
export function useTradingSession(): TradingSession {
  const { address, connector } = useWallet();
  const qc = useQueryClient();
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const status = useQuery({
    queryKey: ['hl', 'agent', address],
    enabled: !!address,
    staleTime: 60_000,
    queryFn: async (): Promise<{ agent: StoredAgent | null; builderApproved: boolean }> => {
      const stored = loadAgent(address!);
      if (!stored) return { agent: null, builderApproved: false };
      const [active, builder] = await Promise.all([
        isAgentActive(address!, stored).catch(() => true),
        isBuilderApproved(address!).catch(() => false),
      ]);
      if (!active) {
        clearAgent(address!);
        return { agent: null, builderApproved: builder };
      }
      return { agent: stored, builderApproved: builder };
    },
  });

  const enable = useCallback(async (): Promise<StoredAgent | null> => {
    if (!address || !connector) return null;
    setEnabling(true);
    setError(null);
    try {
      const provider = (await connector.getProvider()) as EIP1193Provider;
      const agent = await approveNewAgent(provider, address);
      let builderApproved = await isBuilderApproved(address).catch(() => false);
      if (!builderApproved) {
        // Optional: declining the fee approval still leaves trading enabled.
        try {
          await approveBuilder(provider, address);
          builderApproved = true;
        } catch {
          builderApproved = false;
        }
      }
      qc.setQueryData(['hl', 'agent', address], { agent, builderApproved });
      return agent;
    } catch (e) {
      setError(explainError(e));
      return null;
    } finally {
      setEnabling(false);
    }
  }, [address, connector, qc]);

  const disable = useCallback(() => {
    if (!address) return;
    clearAgent(address);
    qc.setQueryData(['hl', 'agent', address], { agent: null, builderApproved: false });
  }, [address, qc]);

  return {
    address,
    agent: status.data?.agent ?? null,
    builderApproved: status.data?.builderApproved ?? false,
    checking: !!address && status.isLoading,
    enabling,
    error,
    enable,
    disable,
  };
}

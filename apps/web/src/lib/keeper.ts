'use client';

import { useQuery, type UseQueryOptions, type UseQueryResult } from '@tanstack/react-query';
import type {
  ActivityResponse,
  ConfigResponse,
  HealthResponse,
  PoolResponse,
  PositionsResponse,
  QueueResponse,
  RescuesResponse,
  TokenResponse,
  WalletResponse,
} from '@parry/shared';
import { KEEPER_URL } from './env';
import { useMounted } from './hooks';

/** Read-only client for the keeper's public API. */
async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${KEEPER_URL}${path}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Keeper API ${res.status} on ${path}`);
  return (await res.json()) as T;
}

/**
 * A query that always reports "loading" until the page has hydrated.
 *
 * Parts of a page hydrate at different moments. Without this, a part that
 * hydrates late could find data already in the cache (fetched by the header
 * a moment earlier) and render something the server never sent.
 */
function useKeeperQuery<T>(options: UseQueryOptions<T, Error, T, readonly unknown[]>): UseQueryResult<T, Error> {
  const mounted = useMounted();
  const query = useQuery(options);
  if (mounted) return query;
  return {
    ...query,
    data: undefined,
    error: null,
    status: 'pending',
    isPending: true,
    isLoading: true,
    isSuccess: false,
    isError: false,
  } as UseQueryResult<T, Error>;
}

const FAST = 5_000;
const SLOW = 30_000;

export function useKeeperHealth() {
  return useKeeperQuery({
    queryKey: ['keeper', 'health'],
    queryFn: () => get<HealthResponse>('/v1/health'),
    refetchInterval: 15_000,
  });
}

export function useShieldConfig() {
  return useKeeperQuery({
    queryKey: ['keeper', 'config'],
    queryFn: () => get<ConfigResponse>('/v1/config'),
    staleTime: SLOW,
    refetchInterval: 60_000,
  });
}

export function usePool() {
  return useKeeperQuery({
    queryKey: ['keeper', 'pool'],
    queryFn: () => get<PoolResponse>('/v1/pool'),
    refetchInterval: FAST,
  });
}

export function useWalletShield(address: string | undefined | null) {
  const a = address?.toLowerCase();
  return useKeeperQuery({
    queryKey: ['keeper', 'wallet', a],
    queryFn: () => get<WalletResponse>(`/v1/wallet/${a}`),
    enabled: !!a,
    refetchInterval: FAST,
  });
}

export function useRescues(limit = 25) {
  return useKeeperQuery({
    queryKey: ['keeper', 'rescues', limit],
    queryFn: () => get<RescuesResponse>(`/v1/rescues?limit=${limit}`),
    refetchInterval: FAST,
  });
}

export function useQueue(limit = 100) {
  return useKeeperQuery({
    queryKey: ['keeper', 'queue', limit],
    queryFn: () => get<QueueResponse>(`/v1/queue?limit=${limit}`),
    refetchInterval: FAST,
  });
}

/** Open positions of the holders the keeper watches, largest first. */
export function usePositions(limit = 100) {
  return useKeeperQuery({
    queryKey: ['keeper', 'positions', limit],
    queryFn: () => get<PositionsResponse>(`/v1/positions?limit=${limit}`),
    refetchInterval: FAST,
  });
}

export function useActivity(limit = 30) {
  return useKeeperQuery({
    queryKey: ['keeper', 'activity', limit],
    queryFn: () => get<ActivityResponse>(`/v1/activity?limit=${limit}`),
    refetchInterval: FAST,
  });
}

export function useToken() {
  return useKeeperQuery({
    queryKey: ['keeper', 'token'],
    queryFn: () => get<TokenResponse>('/v1/token'),
    refetchInterval: SLOW,
  });
}

/**
 * True while the keeper is set up for real but the token has no address yet.
 * Nothing shown then is sample data, and nothing can be covered: the pool,
 * the tiers and the queue all start with the token.
 */
export function usePrelaunch(): boolean {
  const { data } = useToken();
  return !!data && data.mode !== 'demo' && !data.configured;
}

/** Asks the keeper to look at a known holder sooner. Best effort. */
export function hintKeeper(address: string): void {
  void fetch(`${KEEPER_URL}/v1/hint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: address.toLowerCase() }),
  }).catch(() => undefined);
}

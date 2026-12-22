'use client';

import { useQuery, type UseQueryOptions, type UseQueryResult } from '@tanstack/react-query';
import type {
  ActivityResponse,
  CoinRequest,
  CoinResponse,
  ConfigResponse,
  DailyResponse,
  HealthResponse,
  LeadersResponse,
  PoolResponse,
  PositionsResponse,
  ProfileRequest,
  ProfileResponse,
  ProfilesResponse,
  ProofResponse,
  QueueResponse,
  RescuesResponse,
  SearchResponse,
  TokenResponse,
  TradesResponse,
  WalletResponse,
} from '@app/shared';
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
export function useKeeperQuery<T>(options: UseQueryOptions<T, Error, T, readonly unknown[]>): UseQueryResult<T, Error> {
  const mounted = useMounted();
  const query = useQuery(options);
  if (!mounted) {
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
  // A question that has never been answered goes back to "loading" each time it is asked again. While
  // the keeper is down that would flip the screen between "checking" and "unavailable" on every poll.
  // The last word stands until there is a new one.
  if (query.isPending && query.errorUpdatedAt > query.dataUpdatedAt) {
    return {
      ...query,
      status: 'error',
      error: query.failureReason ?? NO_ANSWER,
      isPending: false,
      isLoading: false,
      isError: true,
      isLoadingError: true,
    } as unknown as UseQueryResult<T, Error>;
  }
  return query;
}

const NO_ANSWER = new Error('The keeper did not answer.');

const FAST = 5_000;
const SLOW = 30_000;

export function useKeeperHealth() {
  return useKeeperQuery({
    queryKey: ['keeper', 'health'],
    queryFn: () => get<HealthResponse>('/v1/health'),
    refetchInterval: 15_000,
  });
}

export function useRulesConfig() {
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

/** Cover for one wallet. The address is base58: its capitals matter and are kept. */
export function useWalletCover(address: string | undefined | null) {
  const a = address?.trim() || undefined;
  return useKeeperQuery({
    queryKey: ['keeper', 'wallet', a],
    queryFn: () => get<WalletResponse>(`/v1/wallet/${encodeURIComponent(a ?? '')}`),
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

/** One look at the open positions, largest first. */
export function getPositions(limit: number): Promise<PositionsResponse> {
  return get<PositionsResponse>(`/v1/positions?limit=${limit}`);
}

/** Every open position on the terminal, largest first. Nothing is asked while `enabled` is false. */
export function usePositions(limit = 100, enabled = true) {
  return useKeeperQuery({
    queryKey: ['keeper', 'positions', limit],
    queryFn: () => getPositions(limit),
    enabled,
    refetchInterval: enabled ? FAST : false,
  });
}

export function useActivity(limit = 30) {
  return useKeeperQuery({
    queryKey: ['keeper', 'activity', limit],
    queryFn: () => get<ActivityResponse>(`/v1/activity?limit=${limit}`),
    refetchInterval: FAST,
  });
}

/** Every payment out of the payout wallet, newest first, with the totals they add up to. */
export function useProof(limit = 50) {
  return useKeeperQuery({
    queryKey: ['keeper', 'proof', limit],
    queryFn: () => get<ProofResponse>(`/v1/proof?limit=${limit}`),
    refetchInterval: FAST,
  });
}

/** The pool's work by UTC day, newest first. */
export function useDaily(days = 30) {
  return useKeeperQuery({
    queryKey: ['keeper', 'daily', days],
    queryFn: () => get<DailyResponse>(`/v1/daily?days=${days}`),
    refetchInterval: SLOW,
  });
}

/** The boards. `days` is the window; null is everything since the start. */
export function useLeaders(days: number | null) {
  return useKeeperQuery({
    queryKey: ['keeper', 'leaders', days],
    queryFn: () => get<LeadersResponse>(days === null ? '/v1/leaders' : `/v1/leaders?days=${days}`),
    refetchInterval: SLOW,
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
    body: JSON.stringify({ address }),
  }).catch(() => undefined);
}

/** The coin's description and links as the keeper keeps them. */
export function getCoin(): Promise<CoinResponse> {
  return get<CoinResponse>('/v1/coin');
}

/**
 * Sends the coin's description and links with the collector wallet's signature.
 * The keeper decides; this only asks. Throws with the keeper's own sentence
 * when it will not look at it.
 */
export async function sendCoin(body: CoinRequest): Promise<void> {
  const res = await fetch(`${KEEPER_URL}/v1/coin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return;
  const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(json?.error?.message ?? `The keeper's API answered ${res.status}.`);
}

/* -------------------------------- explorer -------------------------------- */

/** The keeper said there is no such profile: nobody has that name. */
export class NobodyError extends Error {
  constructor() {
    super('Nobody has that name.');
    this.name = 'NobodyError';
  }
}

/** One wallet's profile and figures, by its name or its address. */
export function getProfile(id: string): Promise<ProfileResponse> {
  return fetch(`${KEEPER_URL}/v1/profile/${encodeURIComponent(id)}`, { headers: { accept: 'application/json' } }).then(async (res) => {
    if (res.status === 404) throw new NobodyError();
    if (!res.ok) throw new Error(`Keeper API ${res.status} on a profile`);
    return (await res.json()) as ProfileResponse;
  });
}

/** `fast`: asked every two seconds, while a save is with the keeper. */
export function useProfile(id: string | undefined | null, fast = false) {
  const key = id?.trim() || undefined;
  return useKeeperQuery({
    queryKey: ['keeper', 'profile', key],
    queryFn: () => getProfile(key ?? ''),
    enabled: !!key,
    // A name nobody has will not appear by asking again at once.
    retry: (count, error) => !(error instanceof NobodyError) && count < 2,
    refetchInterval: fast ? 2_000 : SLOW,
  });
}

/** Position changes the keeper recorded, newest first: of one wallet, or of everyone with no wallet named. */
export function useTrades(address: string | null | undefined, limit = 50) {
  const a = address?.trim() || null;
  return useKeeperQuery({
    queryKey: ['keeper', 'trades', a, limit],
    queryFn: () => get<TradesResponse>(`/v1/trades?limit=${limit}${a ? `&address=${encodeURIComponent(a)}` : ''}`),
    // Undefined: a wallet is wanted but not known yet. Null: everyone.
    enabled: address !== undefined,
    refetchInterval: FAST * 2,
    placeholderData: (prev) => prev,
  });
}

export function useProfiles(limit = 12) {
  return useKeeperQuery({
    queryKey: ['keeper', 'profiles', limit],
    queryFn: () => get<ProfilesResponse>(`/v1/profiles?limit=${limit}`),
    refetchInterval: SLOW,
  });
}

/** Who a search finds. Nothing is asked for fewer than two characters. */
export function useSearch(q: string) {
  const text = q.trim();
  return useKeeperQuery({
    queryKey: ['keeper', 'search', text],
    queryFn: () => get<SearchResponse>(`/v1/search?q=${encodeURIComponent(text)}`),
    enabled: text.length >= 2,
    staleTime: FAST,
    placeholderData: (prev) => prev,
  });
}

/**
 * Sends a profile with the wallet's own signature. The keeper decides; this
 * only asks. Throws with the keeper's own sentence when it will not look at it.
 */
export async function sendProfile(body: ProfileRequest): Promise<void> {
  const res = await fetch(`${KEEPER_URL}/v1/profile`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return;
  const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(json?.error?.message ?? `The keeper's API answered ${res.status}.`);
}

/** One older page of trades, from a cursor a newer page gave. */
export function getTrades(address: string | null, cursor: number, limit = 50): Promise<TradesResponse> {
  return get<TradesResponse>(`/v1/trades?limit=${limit}&cursor=${cursor}${address ? `&address=${encodeURIComponent(address)}` : ''}`);
}

import { connection } from 'next/server';
import { coinDefaults, coinJson, isCoinDetails, type CoinDetails } from '@app/shared';
import { KEEPER_URL, SITE_URL } from '@/lib/env';

/**
 * The token's description, at a fixed address for the token's on-chain
 * metadata to point at: wallets and explorers read the description, the
 * picture and the links from here.
 *
 * The description and the links are the ones saved from the launch page
 * (/admin/launch), which the keeper keeps on the collector wallet's signature
 * and its API hands out. Until something is saved, and whenever the API cannot
 * be reached before it ever answered, the built-in description is served, so
 * this address always answers.
 */

/** The last answer the keeper's API gave, so a short outage of the API does not change what is served. */
let last: { details: CoinDetails | null } | null = null;

async function saved(): Promise<CoinDetails | null> {
  try {
    const res = await fetch(`${KEEPER_URL}/v1/coin`, { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(2_500) });
    if (res.ok) {
      const json = (await res.json()) as { details?: unknown } | null;
      last = { details: isCoinDetails(json?.details) ? json.details : null };
    }
  } catch {
    // The API did not answer: what it said last stands.
  }
  return last?.details ?? null;
}

export async function GET(): Promise<Response> {
  // Answered at request time: what is served can change without a new build.
  await connection();
  const details = (await saved()) ?? coinDefaults(SITE_URL);
  return Response.json(coinJson(details, SITE_URL), {
    headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=30' },
  });
}

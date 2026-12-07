import { CollectFeeMode, CpAmm, type PoolState } from '@meteora-ag/cp-amm-sdk';
import { NATIVE_MINT } from '@solana/spl-token';
import type { Connection, PublicKey } from '@solana/web3.js';

/*
 * The token's pool on Meteora (DAMM v2), where it trades once its curve has
 * graduated. This only reads it, and holds it against what the keeper's fee
 * collector checks before it will claim (`collector/live/meteora.ts` in the
 * keeper): the token first, SOL second, the fee taken in SOL only, and 3%.
 */

/** The pool's fee: 3%, flat, for good. */
export const POOL_FEE_BPS = 300;
/** The fee as the program stores it is a numerator over this. */
const FEE_DENOMINATOR = 1_000_000_000n;

/** What a pool on the chain says about itself, held against what the keeper will ask of it. */
export interface PoolCheck {
  /** Null when everything is as the keeper needs it. Otherwise why not, in one sentence. */
  problem: string | null;
  baseFeeBps: number | null;
  tokenVault: string;
  solVault: string;
}

/** The pool's starting base fee, in basis points: the first eight bytes of its fee schedule, over a billion. */
function baseFeeBps(pool: PoolState): number | null {
  try {
    const data = Uint8Array.from((pool.poolFees.baseFee as unknown as { baseFeeInfo: { data: number[] } }).baseFeeInfo.data);
    if (data.length < 8) return null;
    const numerator = new DataView(data.buffer).getBigUint64(0, true);
    return Number((numerator * 10_000n * 100n) / FEE_DENOMINATOR) / 100;
  } catch {
    return null;
  }
}

/** Reads the pool. Null when there is no pool at that address. */
export async function checkPool(conn: Connection, pool: PublicKey, mint: PublicKey): Promise<PoolCheck | null> {
  const amm = new CpAmm(conn);
  const info = await conn.getAccountInfo(pool, 'confirmed');
  if (!info) return null;
  let state: PoolState;
  try {
    state = amm._program.coder.accounts.decode('pool', info.data) as PoolState;
  } catch {
    return { problem: 'The account at the pool address is not a Meteora DAMM v2 pool.', baseFeeBps: null, tokenVault: '', solVault: '' };
  }
  const fee = baseFeeBps(state);
  let problem: string | null = null;
  if (!state.tokenAMint.equals(mint)) problem = "The pool's first token is not this token.";
  else if (!state.tokenBMint.equals(NATIVE_MINT)) problem = 'The pool is not paired with SOL.';
  else if (state.collectFeeMode !== CollectFeeMode.OnlyB) problem = 'The pool does not take its fee in SOL only.';
  else if (fee !== POOL_FEE_BPS / 1) problem = `The pool's fee is ${fee === null ? 'unreadable' : `${fee / 100}%`}, not 3%.`;
  return { problem, baseFeeBps: fee, tokenVault: state.tokenAVault.toBase58(), solVault: state.tokenBVault.toBase58() };
}

/** The positions a wallet holds in a pool, largest first. For finding the position again after a reload. */
export async function positionsOf(conn: Connection, pool: PublicKey, owner: PublicKey): Promise<string[]> {
  const amm = new CpAmm(conn);
  const list = await amm.getUserPositionByPool(pool, owner);
  return list.map((p) => p.position.toBase58());
}

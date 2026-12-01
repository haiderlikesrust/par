import type { HlLedgerDelta, HlLedgerUpdate } from '../ports';
import { norm, num } from '../util';
import type { AccountMode } from './snapshot';

/**
 * Reading Hyperliquid's non-funding ledger. Two questions are asked of it:
 * did a holder pull collateral off its own account, and what moved in and
 * out of the payout wallet.
 */

const lower = (s: unknown): string => (typeof s === 'string' ? norm(s) : '');

const isUsdc = (d: HlLedgerDelta): boolean => d.token === undefined || d.token === 'USDC';

/** USD value of a `send` delta. */
const sendUsd = (d: HlLedgerDelta): number => (d.usdcValue !== undefined ? num(d.usdcValue) : num(d.amount));

/** The fee of a `send`, when it was charged in USDC (it can also be charged in the native token). */
const sendFeeUsd = (d: HlLedgerDelta): number => {
  const token = d['feeToken'];
  return token === undefined || token === '' || token === 'USDC' ? num(d.fee) : 0;
};

/** Dex names: "" is the default perp dex, "spot" is spot, anything else is a builder dex. */
const isDefaultPerp = (dex: unknown): boolean => dex === '' || dex === undefined || dex === null;

export const KNOWN_DELTA_TYPES = new Set([
  'deposit',
  'withdraw',
  'accountClassTransfer',
  'internalTransfer',
  'send',
  'subAccountTransfer',
  'vaultDeposit',
  'vaultWithdraw',
  'vaultCreate',
  'vaultDistribution',
  'vaultLeaderCommission',
  'liquidation',
  'spotTransfer',
  'spotGenesis',
  'rewardsClaim',
  'cStakingTransfer',
  'borrowLend',
  'activateDexAbstraction',
  'accountActivationGas',
  'deployGasAuction',
  'perpDexClassTransfer',
  'gossipPriorityGasAuction',
]);

/**
 * USD a wallet moved off its own collateral in one ledger entry, 0 if the
 * entry is not a self-outflow. Money that came from `payout` is ours and is
 * never counted, and neither is anything flowing in.
 *
 * For a standard account collateral is the default perp balance. For a
 * unified account it is spot USDC as well, since both back the positions.
 */
export function selfOutflowUsd(update: HlLedgerUpdate, wallet: string, mode: AccountMode | null): number {
  const d = update.delta;
  const me = norm(wallet);
  const unified = mode === 'unified';
  switch (d.type) {
    case 'withdraw':
      return num(d.usdc);
    case 'accountClassTransfer':
      // Perp to spot. A unified account has one balance, so this moves nothing out.
      return d.toPerp === false && !unified ? num(d.usdc) : 0;
    case 'internalTransfer':
      return lower(d.user) === me && lower(d.destination) !== me ? num(d.usdc) : 0;
    case 'subAccountTransfer':
      return lower(d.user) === me && lower(d.destination) !== me ? num(d.usdc) : 0;
    case 'vaultDeposit':
      return num(d.usdc);
    case 'send': {
      if (lower(d.user) !== me || !isUsdc(d)) return 0;
      const fromCollateral = isDefaultPerp(d.sourceDex) || (unified && d.sourceDex === 'spot');
      if (!fromCollateral) return 0;
      const toSelf = lower(d.destination) === me;
      const staysCollateral =
        toSelf && (isDefaultPerp(d.destinationDex) || (unified && d.destinationDex === 'spot'));
      return staysCollateral ? 0 : sendUsd(d);
    }
    default:
      return 0;
  }
}

/** Total self-outflow at or after `sinceMs`. */
export function sumSelfOutflowUsd(
  updates: HlLedgerUpdate[],
  wallet: string,
  mode: AccountMode | null,
  sinceMs: number,
): number {
  let total = 0;
  for (const u of updates) {
    if (u.time < sinceMs) continue;
    total += selfOutflowUsd(u, wallet, mode);
  }
  return total;
}

export type TreasuryMove =
  | { kind: 'in'; usd: number }
  | { kind: 'out'; usd: number; feeUsd: number; destination: string | null; nonce: number | null }
  | { kind: 'ignore' }
  | { kind: 'unknown' };

/**
 * What a ledger entry did to the payout wallet's default perp balance, which
 * is the only balance the pools are backed by.
 */
export function classifyTreasury(update: HlLedgerUpdate, payout: string): TreasuryMove {
  const d = update.delta;
  const me = norm(payout);
  const user = lower(d.user);
  const dest = lower(d.destination);
  switch (d.type) {
    case 'deposit':
      return { kind: 'in', usd: num(d.usdc) };
    case 'withdraw':
      return { kind: 'out', usd: num(d.usdc), feeUsd: num(d.fee), destination: null, nonce: null };
    case 'accountClassTransfer':
      return d.toPerp === true
        ? { kind: 'in', usd: num(d.usdc) }
        : { kind: 'out', usd: num(d.usdc), feeUsd: 0, destination: null, nonce: null };
    case 'internalTransfer':
    case 'subAccountTransfer': {
      const usd = num(d.usdc);
      if (dest === me && user !== me) return { kind: 'in', usd };
      if (user === me && dest !== me) {
        return { kind: 'out', usd, feeUsd: num(d.fee), destination: dest || null, nonce: null };
      }
      return { kind: 'ignore' };
    }
    case 'send': {
      if (!isUsdc(d)) return { kind: 'ignore' };
      const usd = sendUsd(d);
      const outOfPerp = user === me && isDefaultPerp(d.sourceDex);
      const intoPerp = dest === me && isDefaultPerp(d.destinationDex);
      if (outOfPerp && intoPerp) return { kind: 'ignore' };
      if (intoPerp) return { kind: 'in', usd };
      if (outOfPerp) {
        return {
          kind: 'out',
          usd,
          feeUsd: sendFeeUsd(d),
          destination: dest || null,
          nonce: typeof d.nonce === 'number' ? d.nonce : null,
        };
      }
      return { kind: 'ignore' };
    }
    case 'vaultDeposit':
      return { kind: 'out', usd: num(d.usdc), feeUsd: 0, destination: lower(d.vault) || null, nonce: null };
    case 'vaultWithdraw': {
      const net = d['netWithdrawnUsd'];
      return { kind: 'in', usd: typeof net === 'string' ? num(net) : num(d.usdc) };
    }
    default:
      return KNOWN_DELTA_TYPES.has(d.type) ? { kind: 'ignore' } : { kind: 'unknown' };
  }
}

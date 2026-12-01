import type { Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Ctx } from '../core/context';
import { KV } from '../core/coverage';
import type { TokenCard } from '../ports';
import { MINUTE, norm } from '../util';
import { Collector } from './collector';
import { HyperCore } from './live/core';
import { ElysiumBridge, MontraFees, ViemWallet, publicClient } from './live/evm';

export { Collector } from './collector';

/**
 * Builds the fee collector, or returns null when it is switched off.
 *
 * This is the one place the dev wallet's key is read. It is taken out of the
 * environment before anything else happens, whether or not it is used, so
 * nothing started later can see it. A key is only ever turned into a signer
 * in live mode; a dry run is a rehearsal that reads and reports.
 */
export function buildCollector(ctx: Ctx, env: NodeJS.ProcessEnv = process.env): Collector | null {
  const key = (env['DEV_PRIVATE_KEY'] ?? '').trim();
  delete env['DEV_PRIVATE_KEY'];

  const { cfg, log } = ctx;
  const c = cfg.collector;
  if (!c.enabled || cfg.mode === 'demo') return null;
  if (!c.devAddress || !cfg.payoutAddress) return null;
  const devAddress = norm(c.devAddress);
  const live = cfg.mode === 'live';

  let account: LocalAccount | null = null;
  if (live) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('DEV_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key');
    account = privateKeyToAccount(key as Hex);
    if (norm(account.address) !== devAddress) throw new Error('DEV_PRIVATE_KEY does not belong to DEV_ADDRESS');
  }
  // Before the token launches there is no pool to claim from. The key above
  // is still checked, so a wrong one is found now and not on launch day.
  if (!cfg.tokenAddress) return null;

  const card = (): (TokenCard & { quoteNative?: boolean | null }) | null => ctx.db.kvJson<TokenCard>(KV.tokenCard);
  const pool = (): { hook: string; poolId: string } | null => {
    const t = card();
    const hook = cfg.hookAddress ?? t?.hook ?? null;
    const poolId = cfg.poolId ?? t?.poolId ?? null;
    return hook && poolId ? { hook, poolId } : null;
  };

  // Reading (fees waiting, bridge proofs) goes to the configured Elysium node.
  // Sending goes through the RPC that relays into Elysium's inbox, which is
  // Montra's unless told otherwise; the dev wallet's nonce and receipts are
  // read from that same RPC so they always agree with what it accepted.
  const elysium = publicClient('elysium', cfg.elysiumRpc);
  const elysiumSend = c.elysiumSendRpc === cfg.elysiumRpc ? elysium : publicClient('elysium', c.elysiumSendRpc);
  const hyperevm = publicClient('hyperevm', c.hyperevmRpc);
  const clog = log.child('collector');

  return new Collector({
    db: ctx.db,
    clock: ctx.clock,
    log: clog,
    isKilled: ctx.isKilled,
    live,
    settings: {
      devAddress,
      payoutAddress: norm(cfg.payoutAddress),
      minClaimWei: BigInt(Math.round(c.minClaimHype * 1e8)) * 10n ** 10n,
      everyMs: c.everyMinutes * MINUTE,
      maxSlippagePct: c.maxSlippagePct,
      maxOrderUsd: c.maxOrderUsd,
    },
    elysium: new ViemWallet({ chain: 'elysium', client: elysiumSend, address: devAddress, account }),
    hyperevm: new ViemWallet({ chain: 'hyperevm', client: hyperevm, address: devAddress, account }),
    fees: new MontraFees({ pool, devAddress, elysium, claimable: async () => (pool() && ctx.chain ? ctx.chain.creatorClaimable() : null) }),
    bridge: new ElysiumBridge({ elysium, hyperevm, devAddress, log: clog }),
    core: new HyperCore({
      network: cfg.network,
      apiUrl: cfg.hlApiUrl,
      devAddress,
      payoutAddress: cfg.payoutAddress,
      account,
      signatureChainId: cfg.signatureChainId,
    }),
    poolFacts: () => {
      const t = card();
      return t ? { recipient: t.recipient ?? null, quoteNative: t.quoteNative ?? null } : null;
    },
  });
}

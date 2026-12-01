import type { Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Ctx } from '../core/context';
import { KV } from '../core/coverage';
import type { TokenCard } from '../ports';
import { MINUTE, errMsg, norm } from '../util';
import { Collector, relaySlippageBps } from './collector';
import { MontraFees, SendVia, ViemWallet, publicClient } from './live/evm';
import { HyperliquidPayoutLedger, RelayApi } from './live/relay';

export { Collector } from './collector';

/**
 * Builds the fee collector, or returns null when it is switched off.
 *
 * This is the one place the dev wallet's key and Relay's API key are read.
 * Both are taken out of the environment before anything else happens,
 * whether or not they are used, so nothing started later can see them. The
 * wallet key is only ever turned into a signer in live mode; a dry run is a
 * rehearsal that reads and reports.
 */
export function buildCollector(ctx: Ctx, env: NodeJS.ProcessEnv = process.env, deps: { fetch?: typeof fetch } = {}): Collector | null {
  const key = (env['DEV_PRIVATE_KEY'] ?? '').trim();
  delete env['DEV_PRIVATE_KEY'];
  const relayKey = (env['RELAY_API_KEY'] ?? '').trim();
  delete env['RELAY_API_KEY'];

  const { cfg, log } = ctx;
  const c = cfg.collector;
  if (!c.enabled || cfg.mode === 'demo') return null;
  if (!c.devAddress || !cfg.payoutAddress) return null;
  const devAddress = norm(c.devAddress);
  const payoutAddress = norm(cfg.payoutAddress);
  const live = cfg.mode === 'live';

  let account: LocalAccount | null = null;
  if (live) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('DEV_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key');
    account = privateKeyToAccount(key as Hex);
    if (norm(account.address) !== devAddress) throw new Error('DEV_PRIVATE_KEY does not belong to DEV_ADDRESS');
    if (!relayKey) throw new Error('RELAY_API_KEY is missing: the fee collector cannot ask Relay for a quote without it');
  }

  const clog = log.child('collector');
  const relay = new RelayApi({ baseUrl: c.relayApi, apiKey: relayKey, devAddress, payoutAddress, router: c.relayRouter, ...(deps.fetch ? { fetch: deps.fetch } : {}) });

  if (!cfg.tokenAddress) {
    // Before the token launches there is no pool to claim from, so there is no
    // collector yet. The wallet key above was still checked, and Relay is
    // asked once for a real order (never funded), so a wrong key or an answer
    // the collector would refuse is found now and not on launch day.
    if (relayKey) {
      void relay.probe(10n ** 18n, relaySlippageBps(c.maxSlippagePct)).then(
        (q) => clog.info('Relay check passed: its order for 1 HYPE is one the collector would sign', { wouldDeliverUsd: q.expectedMicro / 1e6 }),
        (e: unknown) => clog.warn('Relay check FAILED: fees could not be moved as things stand', { reason: errMsg(e).slice(0, 300) }),
      );
    }
    return null;
  }

  const card = (): (TokenCard & { quoteNative?: boolean | null }) | null => ctx.db.kvJson<TokenCard>(KV.tokenCard);
  const pool = (): { hook: string; poolId: string } | null => {
    const t = card();
    const hook = cfg.hookAddress ?? t?.hook ?? null;
    const poolId = cfg.poolId ?? t?.poolId ?? null;
    return hook && poolId ? { hook, poolId } : null;
  };

  // Reading the pool (fees waiting, the registry) goes to the configured Elysium
  // node. The dev wallet itself reads and sends through the RPC that relays
  // Montra's transactions into Elysium's inbox, so its nonce and receipts
  // always agree with what that RPC accepted.
  const elysium = publicClient(cfg.elysiumRpc);
  const elysiumSend = c.elysiumSendRpc === cfg.elysiumRpc ? elysium : publicClient(c.elysiumSendRpc);
  const wallet = new ViemWallet({ client: elysiumSend, address: devAddress, account });
  // That RPC carries only Montra's own transactions. The deposit to Relay is
  // signed by the same wallet and leaves through a general one.
  const relayWallet = c.relaySendRpc === c.elysiumSendRpc ? wallet : new SendVia(wallet, publicClient(c.relaySendRpc));

  return new Collector({
    db: ctx.db,
    clock: ctx.clock,
    log: clog,
    isKilled: ctx.isKilled,
    live,
    settings: {
      devAddress,
      payoutAddress,
      minClaimWei: BigInt(Math.round(c.minClaimHype * 1e8)) * 10n ** 10n,
      everyMs: c.everyMinutes * MINUTE,
      maxSlippagePct: c.maxSlippagePct,
      maxOrderUsd: c.maxOrderUsd,
    },
    elysium: wallet,
    relayWallet,
    fees: new MontraFees({ pool, devAddress, elysium, claimable: async () => (pool() && ctx.chain ? ctx.chain.creatorClaimable() : null) }),
    relay,
    payout: new HyperliquidPayoutLedger(ctx.exchange, payoutAddress),
    // HYPE's price on Hyperliquid, from the same feed the rescue engine reads.
    referencePx: () => {
      if (ctx.mids.isStale()) return null;
      const px = ctx.mids.get()['HYPE'];
      return typeof px === 'number' && px > 0 ? px : null;
    },
    poolFacts: () => {
      const t = card();
      return t ? { recipient: t.recipient ?? null, quoteNative: t.quoteNative ?? null } : null;
    },
  });
}

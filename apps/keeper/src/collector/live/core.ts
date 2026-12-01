import { ExchangeClient, HttpTransport, InfoClient, ValidationError } from '@nktkas/hyperliquid';
import { ApiRequestError } from '@nktkas/hyperliquid/api/exchange';
import type { AbstractWallet } from '@nktkas/hyperliquid/signing';
import { microToAmount, toMicro } from '@parry/shared';
import type { LocalAccount } from 'viem';
import { parseMode } from '../../core/snapshot';
import { HOUR, errMsg, norm, num } from '../../util';
import type { Core, CoreFill, CoreResult, Hex, HypeMarket, SellOrder } from '../types';

interface LooseDelta {
  type?: string;
  usdc?: string;
  amount?: string;
  token?: string;
  toPerp?: boolean;
  user?: string;
  destination?: string;
}

const lower = (s: unknown): string => (typeof s === 'string' ? s.toLowerCase() : '');

/**
 * The dev wallet's account on Hyperliquid, through the SDK. Reads need no
 * key. The three signing calls are the only ones that can move anything, and
 * `sendUsd` will send to the payout wallet and to nothing else.
 */
export class HyperCore implements Core {
  private readonly info: InfoClient;
  private readonly transport: HttpTransport;
  private readonly dev: Hex;
  private readonly payout: string;
  private readonly account: LocalAccount | null;
  private readonly signatureChainId: Hex;
  private cached: { at: number; market: HypeMarket } | null = null;

  constructor(opts: {
    network: 'mainnet' | 'testnet';
    apiUrl: string;
    devAddress: string;
    payoutAddress: string;
    account: LocalAccount | null;
    signatureChainId: Hex;
  }) {
    if (opts.account && norm(opts.account.address) !== norm(opts.devAddress)) throw new Error('the key does not belong to the dev wallet');
    this.transport = new HttpTransport({ isTestnet: opts.network === 'testnet', apiUrl: opts.apiUrl, timeout: 10_000 });
    this.info = new InfoClient({ transport: this.transport });
    this.dev = norm(opts.devAddress) as Hex;
    this.payout = norm(opts.payoutAddress);
    this.account = opts.account;
    this.signatureChainId = opts.signatureChainId;
  }

  async accountMode(): Promise<string> {
    return parseMode(await this.info.userAbstraction({ user: this.dev }));
  }

  /** The HYPE/USDC spot pair, looked up by its tokens. Nothing about it is typed in. */
  async market(): Promise<HypeMarket> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < HOUR) return this.cached.market;
    const meta = await this.info.spotMeta();
    const hype = meta.tokens.find((t) => t.name === 'HYPE');
    const usdc = meta.tokens.find((t) => t.name === 'USDC');
    if (!hype || !usdc) throw new Error('HYPE or USDC is missing from the spot list');
    const pair = meta.universe.find((u) => u.tokens[0] === hype.index && u.tokens[1] === usdc.index);
    if (!pair) throw new Error('there is no HYPE/USDC spot pair');
    const market: HypeMarket = { coin: pair.name, assetId: 10_000 + pair.index, szDecimals: hype.szDecimals, weiDecimals: hype.weiDecimals };
    this.cached = { at: now, market };
    return market;
  }

  async book(): Promise<{ bid: number; ask: number } | null> {
    const { coin } = await this.market();
    const book = await this.info.l2Book({ coin });
    const bid = num(book?.levels[0][0]?.px);
    const ask = num(book?.levels[1][0]?.px);
    return bid > 0 && ask > 0 ? { bid, ask } : null;
  }

  async referencePx(): Promise<number | null> {
    const mids = await this.info.allMids();
    const px = num(mids['HYPE']);
    return px > 0 ? px : null;
  }

  private async spot(coin: string): Promise<number> {
    const state = await this.info.spotClearinghouseState({ user: this.dev });
    const b = state.balances.find((x) => x.coin === coin);
    return b ? Math.max(0, num(b.total) - num(b.hold)) : 0;
  }

  spotHype(): Promise<number> {
    return this.spot('HYPE');
  }

  spotUsdc(): Promise<number> {
    return this.spot('USDC');
  }

  async perpWithdrawable(): Promise<number> {
    const state = await this.info.clearinghouseState({ user: this.dev });
    return num(state.withdrawable);
  }

  async fills(sinceMs: number): Promise<CoreFill[]> {
    const { coin } = await this.market();
    const fills = await this.info.userFillsByTime({ user: this.dev, startTime: Math.max(0, Math.floor(sinceMs)) });
    const out: CoreFill[] = [];
    for (const f of fills) {
      if (f.coin !== coin || f.side !== 'A') continue;
      out.push({
        cloid: typeof f.cloid === 'string' ? f.cloid : null,
        sz: num(f.sz),
        px: num(f.px),
        // A sell is paid in USDC, and so is its fee. A fee in anything else does not come out of the proceeds.
        feeUsdc: f.feeToken === 'USDC' ? num(f.fee) : 0,
        time: f.time,
      });
    }
    return out;
  }

  private async ledger(sinceMs: number): Promise<{ time: number; delta: LooseDelta }[]> {
    const rows = await this.info.userNonFundingLedgerUpdates({ user: this.dev, startTime: Math.max(0, Math.floor(sinceMs)) });
    return rows as unknown as { time: number; delta: LooseDelta }[];
  }

  async hasToPerp(micro: number, sinceMs: number): Promise<boolean> {
    return (await this.ledger(sinceMs)).some(
      ({ delta: d }) => d.type === 'accountClassTransfer' && d.toPerp === true && toMicro(num(d.usdc)) === micro,
    );
  }

  async hasSend(destination: string, micro: number, sinceMs: number): Promise<boolean> {
    const dest = norm(destination);
    return (await this.ledger(sinceMs)).some(({ delta: d }) => {
      if (lower(d.destination) !== dest || lower(d.user) !== this.dev) return false;
      if (d.type === 'internalTransfer') return toMicro(num(d.usdc)) === micro;
      return d.type === 'send' && d.token === 'USDC' && toMicro(num(d.amount)) === micro;
    });
  }

  /**
   * Runs one signed action under a nonce the caller chose and stored. The
   * exchange takes each nonce once, so sending the same action again after a
   * timeout can never apply it twice.
   */
  private async act(nonce: number, fn: (client: ExchangeClient) => Promise<unknown>): Promise<CoreResult> {
    if (!this.account) return { ok: false, error: 'this is a rehearsal: there is no key to sign with', definite: true };
    const client = new ExchangeClient({
      transport: this.transport,
      wallet: this.account as unknown as AbstractWallet,
      signatureChainId: this.signatureChainId,
      nonceManager: () => nonce,
    });
    try {
      await fn(client);
      return { ok: true };
    } catch (e) {
      // The exchange answered and refused, or the request never left: nothing moved.
      if (e instanceof ApiRequestError || e instanceof ValidationError) return { ok: false, error: errMsg(e), definite: true };
      return { ok: false, error: errMsg(e), definite: false };
    }
  }

  async sell(order: SellOrder): Promise<CoreResult> {
    const { assetId } = await this.market();
    return this.act(order.nonce, (c) =>
      c.order({
        orders: [{ a: assetId, b: false, p: order.limitPx, s: order.sz, r: false, t: { limit: { tif: 'Ioc' } }, c: order.cloid }],
        grouping: 'na',
      }),
    );
  }

  toPerp(micro: number, nonce: number): Promise<CoreResult> {
    return this.act(nonce, (c) => c.usdClassTransfer({ amount: microToAmount(micro), toPerp: true }));
  }

  async sendUsd(destination: string, micro: number, nonce: number): Promise<CoreResult> {
    if (norm(destination) !== this.payout) return { ok: false, error: 'the collector only ever sends to the payout wallet', definite: true };
    return this.act(nonce, (c) => c.usdSend({ destination: this.payout as Hex, amount: microToAmount(micro) }));
  }
}

import { toMicro } from '@parry/shared';
import { classifyTreasury } from '../../core/ledger';
import type { Exchange } from '../../ports';
import { errMsg, norm } from '../../util';
import { RelayRefusal, type Hex, type PayoutLedger, type Relay, type RelayQuote, type RelayState } from '../types';
import { ELYSIUM_ID } from './evm';

const HYPERLIQUID_ID = 1337;
const NATIVE = '0x0000000000000000000000000000000000000000';
/** How Relay names USDC in a Hyperliquid perp balance, and the decimals it counts it in. */
const HL_USDC = '0x00000000000000000000000000000000';
const HL_USDC_DECIMALS = 8;
const TIMEOUT_MS = 20_000;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const refuse = (why: string): never => {
  throw new RelayRefusal(why);
};

/** A whole number of smallest units, or a refusal. */
function units(v: unknown, what: string): bigint {
  const s = str(v);
  if (!/^\d+$/.test(s)) refuse(`${what} is not a whole amount`);
  return BigInt(s);
}

/** Relay's 8-decimal USDC amount as micro, rounded down. */
const usdcMicro = (amount: bigint): number => Number(amount / 10n ** BigInt(HL_USDC_DECIMALS - 6));

interface Expect {
  amountWei: bigint;
  payout: string;
  router: string;
}

/** The part every answer has, with or without an order: who is paid, in what, and how much. */
function checkDetails(j: Json, want: Expect): { expected: bigint; minimum: bigint | null } {
  const details = obj(j['details']) ?? refuse('the answer has no details');
  if (norm(str(details['recipient'])) !== norm(want.payout)) refuse('the recipient is not the payout wallet');
  const cin = obj(details['currencyIn']) ?? refuse('the answer does not say what goes in');
  const cinCur = obj(cin['currency']) ?? refuse('the answer does not name the currency going in');
  if (Number(cinCur['chainId']) !== ELYSIUM_ID || norm(str(cinCur['address'])) !== NATIVE) refuse('what goes in is not HYPE on Elysium');
  if (units(cin['amount'], 'the amount going in') !== want.amountWei) refuse('the amount going in is not the amount asked for');
  const cout = obj(details['currencyOut']) ?? refuse('the answer does not say what comes out');
  const coutCur = obj(cout['currency']) ?? refuse('the answer does not name the currency coming out');
  if (Number(coutCur['chainId']) !== HYPERLIQUID_ID || str(coutCur['address']).toLowerCase() !== HL_USDC || Number(coutCur['decimals']) !== HL_USDC_DECIMALS) {
    refuse('what comes out is not USDC in a Hyperliquid perp balance');
  }
  const expected = units(cout['amount'], 'the amount coming out');
  const minimum = cout['minimumAmount'] === undefined || cout['minimumAmount'] === null ? null : units(cout['minimumAmount'], 'the minimum coming out');
  return { expected, minimum };
}

/**
 * Checks an order from Relay before anything is signed for it. Throws
 * `RelayRefusal` unless every one of these holds:
 *
 * - there is exactly one step, a transaction on Elysium, to Relay's router,
 *   carrying exactly the HYPE asked for;
 * - what is delivered is USDC on Hyperliquid, to the payout wallet;
 * - the order the transaction funds pays the payout wallet and nobody else,
 *   and the transaction's data names that order.
 *
 * The data itself is Relay's and is not decoded here. It can only spend the
 * HYPE the transaction carries, which is why each transfer is capped.
 */
export function checkQuote(answer: unknown, want: Expect): RelayQuote {
  const j = obj(answer) ?? refuse('the answer is not an object');
  const requestId = str(j['requestId']) || str(obj((j['steps'] as unknown[] | undefined)?.[0])?.['requestId']);
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) refuse('the answer has no request id');

  const steps = Array.isArray(j['steps']) ? j['steps'] : refuse('the answer has no steps');
  if (steps.length !== 1) refuse(`expected one step, got ${steps.length}`);
  const step = obj(steps[0]) ?? refuse('the step is not an object');
  if (step['kind'] !== 'transaction' || step['id'] !== 'deposit') refuse(`the step is ${str(step['id'])}/${str(step['kind'])}, not a deposit transaction`);
  // The current API puts the transaction on the step; the one it replaces put it in a list of one.
  const items = Array.isArray(step['items']) ? step['items'] : null;
  if (items && items.length !== 1) refuse(`expected one transaction, got ${items.length}`);
  const data = obj(step['data']) ?? obj(obj(items?.[0])?.['data']) ?? refuse('the step carries no transaction');

  if (Number(data['chainId']) !== ELYSIUM_ID) refuse('the transaction is not on Elysium');
  if (norm(str(data['to'])) !== norm(want.router)) refuse(`the transaction goes to ${str(data['to'])}, not Relay's router`);
  if (units(data['value'], 'the transaction value') !== want.amountWei) refuse('the transaction does not carry the amount asked for');
  const calldata = str(data['data']);
  if (!/^0x[0-9a-fA-F]{8,}$/.test(calldata)) refuse('the transaction has no call data');

  const { expected, minimum: detailsMinimum } = checkDetails(j, want);

  // The order this deposit funds, which is what Relay's solver is held to.
  const v2 = obj(obj(j['protocol'])?.['v2']) ?? refuse('the answer carries no order to check');
  const orderId = str(v2['orderId']);
  if (!/^0x[0-9a-fA-F]{64}$/.test(orderId)) refuse('the order has no id');
  if (!calldata.toLowerCase().includes(orderId.slice(2).toLowerCase())) refuse('the transaction does not name the order');
  const output = obj(obj(v2['orderData'])?.['output']) ?? refuse('the order has no output');
  if (str(output['chainId']) !== 'hyperliquid') refuse('the order does not deliver on Hyperliquid');
  const payments = Array.isArray(output['payments']) ? output['payments'] : refuse('the order pays nobody');
  if (payments.length !== 1) refuse(`the order pays ${payments.length} parties, not one`);
  const pay = obj(payments[0]) ?? refuse('the order payment is not an object');
  if (norm(str(pay['recipient'])) !== norm(want.payout)) refuse('the order does not pay the payout wallet');
  if (str(pay['currency']).toLowerCase() !== HL_USDC) refuse('the order does not pay USDC');
  const minimum = units(pay['minimumAmount'], 'the order minimum');
  if (detailsMinimum !== null && detailsMinimum < minimum) refuse('the answer disagrees with itself about the minimum');
  if (minimum > expected) refuse('the order minimum is above what it expects to deliver');

  return {
    requestId: requestId.toLowerCase() as Hex,
    tx: { to: norm(want.router), data: calldata as Hex, valueWei: want.amountWei },
    expectedMicro: usdcMicro(expected),
    minimumMicro: usdcMicro(minimum),
  };
}

/** Relay's word on one order, reduced to what the collector acts on. */
export function readStatus(answer: unknown): RelayState {
  const j = obj(answer);
  if (!j) return { state: 'pending' };
  const status = str(j['status']);
  if (status === 'success') {
    const hashes = Array.isArray(j['txHashes']) ? j['txHashes'].filter((h): h is string => typeof h === 'string' && h.length > 0) : [];
    // Settled only once the delivery itself is named.
    return hashes.length > 0 ? { state: 'delivered', hashes } : { state: 'pending' };
  }
  if (status === 'refund') return { state: 'refunded', reason: str(j['details']) || str(j['failReason']) || null };
  if (status === 'failure') {
    // A failure is usually retried or refunded. It is final only when Relay says no refund will follow.
    const noRefund = str(j['refundFailReason']);
    return noRefund ? { state: 'failed', reason: noRefund } : { state: 'pending' };
  }
  if (status === 'waiting') return { state: 'waiting' };
  return { state: 'pending' };
}

export interface RelayApiOptions {
  baseUrl: string;
  /** Sent with every request. Relay's quote endpoint refuses requests without one. */
  apiKey: string;
  devAddress: string;
  payoutAddress: string;
  router: string;
  fetch?: typeof fetch;
}

/** Relay's HTTP API. It asks and reads; it holds no wallet key and signs nothing. */
export class RelayApi implements Relay {
  private readonly o: RelayApiOptions;
  private readonly fetch: typeof fetch;

  constructor(opts: RelayApiOptions) {
    this.o = { ...opts, baseUrl: opts.baseUrl.replace(/\/$/, '') };
    this.fetch = opts.fetch ?? fetch;
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', accept: 'application/json', ...(this.o.apiKey ? { 'x-api-key': this.o.apiKey } : {}) };
  }

  /**
   * An answer Relay gave on purpose (a bad key, a closed route, an amount it
   * will not take) is a refusal. Being turned away for volume, or not being
   * reachable at all, is an ordinary error and is simply tried again.
   */
  private async read(res: Response, what: string): Promise<unknown> {
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (res.ok) return body ?? refuse(`${what}: the answer is not JSON`);
    const b = obj(body);
    const said = [str(b?.['errorCode']), str(b?.['message'])].filter(Boolean).join(': ') || text.slice(0, 160);
    if (res.status === 429 || res.status >= 500) throw new Error(`${what}: Relay answered ${res.status} ${said}`);
    return refuse(`${what}: Relay answered ${res.status} ${said}`);
  }

  private body(amountWei: bigint): Json {
    return {
      user: this.o.devAddress,
      recipient: this.o.payoutAddress,
      // Where a deposit Relay cannot deliver is sent back: the wallet it came from.
      refundTo: this.o.devAddress,
      originChainId: ELYSIUM_ID,
      originCurrency: NATIVE,
      destinationChainId: HYPERLIQUID_ID,
      destinationCurrency: HL_USDC,
      amount: amountWei.toString(),
      tradeType: 'EXACT_INPUT',
    };
  }

  private async ask(body: Json): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${this.o.baseUrl}/quote/v3`, { method: 'POST', headers: this.headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new Error(`Relay could not be reached: ${errMsg(e)}`);
    }
    return this.read(res, 'quote');
  }

  async price(amountWei: bigint): Promise<{ expectedMicro: number }> {
    const j = obj(await this.ask({ ...this.body(amountWei), indicativeQuote: true })) ?? refuse('the answer is not an object');
    const { expected } = checkDetails(j, { amountWei, payout: this.o.payoutAddress, router: this.o.router });
    return { expectedMicro: usdcMicro(expected) };
  }

  async quote(amountWei: bigint, slippageBps: number): Promise<RelayQuote> {
    const answer = await this.ask({ ...this.body(amountWei), slippageTolerance: String(Math.round(slippageBps)) });
    return checkQuote(answer, { amountWei, payout: this.o.payoutAddress, router: this.o.router });
  }

  async status(requestId: string): Promise<RelayState> {
    let res: Response;
    try {
      res = await this.fetch(`${this.o.baseUrl}/intents/status/v3?requestId=${encodeURIComponent(requestId)}`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new Error(`Relay could not be reached: ${errMsg(e)}`);
    }
    // A status that cannot be read is never taken for an outcome: it is asked for again.
    if (!res.ok) throw new Error(`status: Relay answered ${res.status}`);
    return readStatus(await res.json().catch(() => null));
  }
}

/** The payout wallet's own ledger on Hyperliquid: the only thing that counts as "arrived". */
export class HyperliquidPayoutLedger implements PayoutLedger {
  private readonly exchange: Exchange;
  private readonly payout: string;

  constructor(exchange: Exchange, payoutAddress: string) {
    this.exchange = exchange;
    this.payout = norm(payoutAddress);
  }

  async inbound(sinceMs: number): Promise<{ hash: string; micro: number; time: number }[]> {
    const updates = await this.exchange.ledgerUpdates(this.payout, sinceMs, undefined, { lane: 'misc' });
    const out: { hash: string; micro: number; time: number }[] = [];
    for (const u of updates) {
      const move = classifyTreasury(u, this.payout);
      if (move.kind === 'in') out.push({ hash: u.hash.toLowerCase(), micro: toMicro(move.usd), time: u.time });
    }
    return out;
  }
}

import { microToAmount } from '@app/shared';
import type { SignerLimits } from '../config';
import { Refused, type Payment } from '../ports';
import { DAY, isAddress } from '../util';

export interface GuardOptions {
  /** The payout wallet. A payment to it is refused. */
  address: string;
  limits: SignerLimits;
  /** True while the kill file exists. */
  isKilled: () => boolean;
  now: () => number;
  /** Derives the venue account a wallet's rescue must name. When given, a rescue naming any other account is refused. */
  accountIdOf?: (owner: string) => string;
}

const ACCOUNT_ID_RE = /^0x[0-9a-f]{64}$/;

/**
 * The signer's own copy of the hard limits: per payment, per wallet per day
 * and overall per day. The sender applies the same limits from the database
 * before it ever asks for a signature; these are the last line, kept inside
 * the one object that can sign, in case everything above it is wrong.
 *
 * The daily totals are counted when a payment is signed, not when it lands,
 * and live in memory. A signature that later expires still counts, so the
 * totals can only overstate what went out, never understate it.
 */
export class PaymentGuard {
  private readonly opts: GuardOptions;
  private readonly signed: { ts: number; owner: string; amountMicro: number }[] = [];

  constructor(opts: GuardOptions) {
    this.opts = opts;
  }

  /** Throws `Refused` when the payment may not be signed. Nothing is counted yet. */
  check(p: Payment): void {
    const { limits, address, isKilled, accountIdOf } = this.opts;
    if (isKilled()) throw new Refused('kill file present');
    if (!Number.isInteger(p.amountMicro) || p.amountMicro <= 0) throw new Refused('bad amount');
    if (!isAddress(p.owner)) throw new Refused(`destination is not a Solana address: ${String(p.owner)}`);
    if (p.owner === address) throw new Refused('destination is the payout wallet');
    if (p.kind === 'margin') {
      if (!ACCOUNT_ID_RE.test(p.accountId)) throw new Refused('bad venue account id');
      if (accountIdOf && accountIdOf(p.owner) !== p.accountId) throw new Refused("the venue account is not the destination's own");
    }
    if (p.amountMicro > limits.maxSendMicro) throw new Refused(`over the per-transfer limit (${microToAmount(p.amountMicro)} USDC)`);
    const { dest, all } = this.lastDay(p.owner);
    if (dest + p.amountMicro > limits.maxDestDailyMicro) throw new Refused('over the daily limit for this wallet');
    if (all + p.amountMicro > limits.maxGlobalDailyMicro) throw new Refused('over the daily limit');
  }

  /** Counts a payment that has just been signed. */
  record(p: Payment): void {
    this.signed.push({ ts: this.opts.now(), owner: p.owner, amountMicro: p.amountMicro });
  }

  private lastDay(owner: string): { dest: number; all: number } {
    const since = this.opts.now() - DAY;
    while (this.signed.length > 0 && (this.signed[0]?.ts ?? 0) <= since) this.signed.shift();
    let dest = 0;
    let all = 0;
    for (const s of this.signed) {
      all += s.amountMicro;
      if (s.owner === owner) dest += s.amountMicro;
    }
    return { dest, all };
  }
}

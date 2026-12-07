import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import type { SignerLimits } from '../../config';
import { Refused, type Clock, type Payment, type SignedTx, type Signer } from '../../ports';
import { PaymentGuard } from '../signer-guard';
import { FAKE_VALID_BLOCKS, encodeFakeTx, type FakeSettlement } from './settlement';

/**
 * What goes wrong with the next signing:
 *  - "refuse": a definite no, as when the simulation shows the transfer would fail.
 *  - "throw": any other failure on the way to a signature (the node gave no blockhash).
 * Either way nothing was signed, so nothing can move.
 */
export type SignFault = 'refuse' | 'throw';

export interface FakeSignerOptions {
  /** With limits the fake enforces them as the real signer does. */
  limits?: SignerLimits;
  isKilled?: () => boolean;
  clock?: Clock;
  accountIdOf?: (owner: string) => string;
  /** Goes into every signature. The demo passes one per run so a signature never repeats an earlier run's. */
  salt?: string;
}

/**
 * Holds no key. It "signs" by packing the payment into bytes the fake chain
 * understands, with a signature that is unique for every signing and a last
 * valid block height taken from the fake chain. Like the real signer it never
 * sends anything.
 */
export class FakeSigner implements Signer {
  readonly address: string;
  readonly dryRun = false;
  readonly faults: SignFault[] = [];
  /** Every payment handed over for signing, in order, signed or not. */
  readonly requests: Payment[] = [];
  /** Every transaction signed, in order. */
  readonly signed: (SignedTx & { payment: Payment })[] = [];
  /** When true the next signing repeats the previous signature, as an identical transaction on the same blockhash would. */
  repeatNext = false;
  private readonly settlement: FakeSettlement;
  private readonly guard: PaymentGuard | null;
  private counter = 0;
  private readonly salt: string;

  constructor(settlement: FakeSettlement, address: string, opts: FakeSignerOptions = {}) {
    this.settlement = settlement;
    this.address = address;
    this.salt = opts.salt ?? '';
    const clock = opts.clock;
    this.guard = opts.limits
      ? new PaymentGuard({
          address,
          limits: opts.limits,
          isKilled: opts.isKilled ?? (() => false),
          now: () => (clock ? clock.now() : Date.now()),
          accountIdOf: opts.accountIdOf,
        })
      : null;
  }

  async sign(payment: Payment): Promise<SignedTx> {
    this.requests.push({ ...payment });
    const fault = this.faults.shift();
    if (fault === 'refuse') throw new Refused('Insufficient funds: the simulation failed');
    if (fault === 'throw') throw new Error('socket hang up');
    this.guard?.check(payment);

    const last = this.signed[this.signed.length - 1];
    let tx: SignedTx;
    if (this.repeatNext && last) {
      this.repeatNext = false;
      tx = { sig: last.sig, raw: last.raw, lastValidHeight: last.lastValidHeight };
    } else {
      const digest = createHash('sha512').update(`${this.salt}:${this.address}:${++this.counter}:${JSON.stringify(payment)}`).digest();
      const sig = bs58.encode(digest);
      const lastValidHeight = this.settlement.height + FAKE_VALID_BLOCKS;
      tx = { sig, raw: encodeFakeTx({ sig, payer: this.address, payment: { ...payment }, lastValidHeight }), lastValidHeight };
    }
    this.guard?.record(payment);
    this.signed.push({ ...tx, payment: { ...payment } });
    return tx;
  }
}

import { microToAmount } from '@app/shared';
import type { SignerLimits } from '../config';
import type { Logger } from '../log';
import type { Payment, SignedTx, Signer } from '../ports';
import { SYSTEM_PROGRAM } from '../util';
import { PaymentGuard } from './signer-guard';

/**
 * The dry-run signer. It holds no key, signs nothing and talks to nobody:
 * it writes down what would have been paid, so the rest of the keeper can be
 * exercised end to end. The sender sees `dryRun` and never broadcasts, so
 * what `sign` hands back is an empty placeholder and not a transaction.
 *
 * Given the limits, it refuses what the live signer would refuse, so a
 * rehearsal shows the same refusals.
 */
export class DryRunSigner implements Signer {
  readonly address: string;
  readonly dryRun = true;
  readonly wouldSend: (Payment & { at: number })[] = [];
  private readonly log: Logger;
  private readonly guard: PaymentGuard | null;

  constructor(log: Logger, payoutAddress: string | null, limits: SignerLimits | null = null) {
    this.log = log;
    // With no payout wallet configured there is nobody to pay from; the all-zero address stands in.
    this.address = payoutAddress ?? SYSTEM_PROGRAM;
    this.guard = limits ? new PaymentGuard({ address: this.address, limits, isKilled: () => false, now: () => Date.now() }) : null;
  }

  async sign(payment: Payment): Promise<SignedTx> {
    this.guard?.check(payment);
    this.guard?.record(payment);
    this.wouldSend.push({ ...payment, at: Date.now() });
    if (this.wouldSend.length > 1000) this.wouldSend.splice(0, 500);
    this.log.info('DRY-RUN would pay', {
      kind: payment.kind,
      destination: payment.owner,
      amount: microToAmount(payment.amountMicro),
    });
    return { sig: '', raw: '', lastValidHeight: 0 };
  }
}

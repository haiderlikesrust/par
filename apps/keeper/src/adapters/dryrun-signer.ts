import { microToAmount } from '@parry/shared';
import type { Logger } from '../log';
import type { SendOutcome, Signer, UsdSendRequest } from '../ports';
import { ZERO_ADDRESS, norm } from '../util';

/**
 * The dry-run signer. It holds no key, signs nothing and talks to nobody:
 * it writes down what would have been sent and reports success, so the rest
 * of the keeper can be exercised end to end.
 */
export class DryRunSigner implements Signer {
  readonly address: string;
  readonly dryRun = true;
  readonly wouldSend: (UsdSendRequest & { at: number })[] = [];
  private readonly log: Logger;

  constructor(log: Logger, payoutAddress: string | null) {
    this.log = log;
    this.address = norm(payoutAddress ?? ZERO_ADDRESS);
  }

  async usdSend(req: UsdSendRequest): Promise<SendOutcome> {
    this.wouldSend.push({ ...req, at: Date.now() });
    if (this.wouldSend.length > 1000) this.wouldSend.splice(0, 500);
    this.log.info('DRY-RUN would send', {
      destination: req.destination,
      amount: microToAmount(req.amountMicro),
      nonce: req.nonce,
    });
    return { ok: true };
  }
}

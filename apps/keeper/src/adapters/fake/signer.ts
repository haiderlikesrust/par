import type { SendOutcome, Signer, UsdSendRequest } from '../../ports';
import { norm } from '../../util';
import type { FakeExchange } from './exchange';

/**
 * What goes wrong with the next submission:
 *  - "lost-before": the request never arrives and we time out. Nothing moved.
 *  - "lost-after": the exchange applies it but the answer is lost, so we time out.
 *  - "reject": the exchange answers with a definite refusal.
 *  - "throw-before" / "throw-after": as the lost pair, but surfacing as a thrown error.
 */
export type Fault = 'lost-before' | 'lost-after' | 'reject' | 'throw-before' | 'throw-after';

/** Signs nothing: applies transfers straight to the fake exchange, with scriptable faults. */
export class FakeSigner implements Signer {
  readonly address: string;
  readonly dryRun = false;
  readonly faults: Fault[] = [];
  readonly requests: UsdSendRequest[] = [];
  private readonly exchange: FakeExchange;

  constructor(exchange: FakeExchange, address: string) {
    this.exchange = exchange;
    this.address = norm(address);
  }

  async usdSend(req: UsdSendRequest): Promise<SendOutcome> {
    this.requests.push({ ...req });
    const fault = this.faults.shift();
    if (fault === 'lost-before') return { ok: false, error: 'timeout', definite: false };
    if (fault === 'throw-before') throw new Error('socket hang up');
    if (fault === 'reject') return { ok: false, error: 'Insufficient balance for withdrawal', definite: true };

    const res = this.exchange.applyUsdSend(this.address, req.destination, req.amountMicro, req.nonce);

    if (fault === 'lost-after') return { ok: false, error: 'timeout', definite: false };
    if (fault === 'throw-after') throw new Error('socket hang up');
    return res.ok ? { ok: true } : { ok: false, error: res.error, definite: true };
  }
}

import type { FakeSettlement } from './settlement';
import type { FakeVenue } from './venue';

/**
 * Joins the fakes up the way the real services are joined: a rescue that
 * lands on the fake chain is a deposit on its way to the holder's account at
 * the fake venue, which credits it after the venue's delay. The deposit
 * carries the nonce the vault gave it, and that nonce is how the keeper later
 * asks the venue whether this very deposit has been credited.
 */
export function joinFakes(f: { settlement: FakeSettlement; venue: FakeVenue }): void {
  const { settlement, venue } = f;
  settlement.onLanded = (tx) => {
    if (tx.payment.kind === 'margin') venue.deposit(tx.payment.accountId, tx.payment.amountMicro, tx.nonce);
  };
}

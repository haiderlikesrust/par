import { keccak_256 } from '@noble/hashes/sha3';
import { addressBytes } from '../util';

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString('hex')}`;

/**
 * Orderly's account id for a Solana wallet under a broker:
 * keccak256(the wallet's 32-byte public key, then keccak256 of the broker id's
 * UTF-8 bytes), written as 0x hex.
 *
 * It is pure arithmetic, so the keeper never has to ask the venue which
 * account a rescue pays into: the id is derived from the holder's own address,
 * and a deposit naming it can only ever credit that holder.
 */
export function orderlyAccountId(owner: string, brokerId: string): string {
  const key = addressBytes(owner);
  if (!key) throw new Error(`not a Solana address: ${owner}`);
  const broker = keccak_256(new TextEncoder().encode(brokerId));
  const both = new Uint8Array(64);
  both.set(key, 0);
  both.set(broker, 32);
  return hex(keccak_256(both));
}

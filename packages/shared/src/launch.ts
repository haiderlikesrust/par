import { BRAND } from './brand';
import type { Envelope } from './types';

/**
 * Telling the keeper which token was launched, from the launch page.
 *
 * The page asks the wallet that launched the token to sign one short message
 * that names the token and its curve. The keeper takes the launch only if the
 * signature is the collector wallet's and the chain agrees with the message.
 * A signature moves nothing and gives no right over the wallet: it only says
 * "this is the launch", and saying it twice changes nothing.
 */

/** The message the collector wallet signs. The page and the keeper must build exactly the same text. */
export function launchMessage(network: 'mainnet' | 'testnet', token: string, curve: string): string {
  return [`${BRAND.name}: use this launch.`, `Network: ${network}`, `Token: ${token}`, `Curve: ${curve}`].join('\n');
}

/** What the page sends: the two addresses, and the wallet's signature of `launchMessage`, in base64. */
export interface LaunchRequest {
  token: string;
  curve: string;
  signature: string;
}

export interface LaunchResponse extends Envelope {
  /** True once the keeper knows the token. */
  configured: boolean;
  tokenAddress: string | null;
  curveAddress: string | null;
  /** Where the keeper has the token from: its own settings, or a launch saved from the page. */
  source: 'settings' | 'saved' | null;
  /** True while the keeper is waiting for a launch and would take one. */
  listening: boolean;
  /** Why it would not, in one sentence. Null while it is listening or already has the token. */
  notListening: string | null;
  /** The last launch the keeper was sent and did not take. */
  refused: { curve: string; reason: string; at: number } | null;
}

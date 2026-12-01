'use client';

import { ExchangeClient } from '@nktkas/hyperliquid';
import type { AbstractWallet } from '@nktkas/hyperliquid/signing';
import { createWalletClient, custom, type EIP1193Provider } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AGENT_NAME, BUILDER, NETWORK } from '../env';
import { httpTransport, info } from './client';

/**
 * Parry trades through a Hyperliquid "API wallet" (agent): a key generated in
 * this browser and approved once by the user's wallet. It can place and
 * cancel orders on the account. It cannot withdraw or transfer funds.
 */
export interface StoredAgent {
  privateKey: `0x${string}`;
  address: `0x${string}`;
  approvedAt: number;
}

const storageKey = (user: string): string => `parry.agent.${NETWORK}.${user.toLowerCase()}`;

export function loadAgent(user: string): StoredAgent | null {
  try {
    const raw = window.localStorage.getItem(storageKey(user));
    if (!raw) return null;
    const a = JSON.parse(raw) as StoredAgent;
    return /^0x[0-9a-fA-F]{64}$/.test(a.privateKey) && /^0x[0-9a-fA-F]{40}$/.test(a.address) ? a : null;
  } catch {
    return null;
  }
}

function saveAgent(user: string, agent: StoredAgent): void {
  try {
    window.localStorage.setItem(storageKey(user), JSON.stringify(agent));
  } catch {
    // Private mode: the agent lives for this tab only.
  }
}

export function clearAgent(user: string): void {
  try {
    window.localStorage.removeItem(storageKey(user));
  } catch {
    // nothing to clear
  }
}

/** True if Hyperliquid still lists this agent for the account. */
export async function isAgentActive(user: string, agent: StoredAgent): Promise<boolean> {
  const agents = await info().extraAgents({ user: user as `0x${string}` });
  const now = Date.now();
  return agents.some(
    (a) =>
      a.address.toLowerCase() === agent.address.toLowerCase() &&
      (a.validUntil == null || a.validUntil > now),
  );
}

/** A client that signs with the user's own wallet, on whatever chain it is on. */
function userExchange(provider: EIP1193Provider, user: `0x${string}`): ExchangeClient {
  const wallet = createWalletClient({ account: user, transport: custom(provider) });
  return new ExchangeClient({
    transport: httpTransport(),
    // A viem wallet client satisfies the SDK's JSON-RPC wallet shape.
    wallet: wallet as unknown as AbstractWallet,
  });
}

/**
 * Generates a fresh key and asks the wallet to approve it. A new key every
 * time: Hyperliquid advises against ever re-using an agent address.
 */
export async function approveNewAgent(provider: EIP1193Provider, user: `0x${string}`): Promise<StoredAgent> {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  await userExchange(provider, user).approveAgent({
    agentAddress: account.address,
    agentName: AGENT_NAME,
  });
  const agent: StoredAgent = { privateKey, address: account.address, approvedAt: Date.now() };
  saveAgent(user, agent);
  return agent;
}

/** Whether the user has approved Parry's builder fee (always true when none is configured). */
export async function isBuilderApproved(user: string): Promise<boolean> {
  if (!BUILDER) return true;
  const max = await info().maxBuilderFee({ user: user as `0x${string}`, builder: BUILDER.address });
  return max >= BUILDER.fee;
}

export async function approveBuilder(provider: EIP1193Provider, user: `0x${string}`): Promise<void> {
  if (!BUILDER) return;
  // fee is in tenths of a basis point: 10 -> "0.01%"
  const pct = `${(BUILDER.fee / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}%`;
  await userExchange(provider, user).approveBuilderFee({ builder: BUILDER.address, maxFeeRate: pct });
}

/** Turns exchange and wallet errors into one sentence a person can act on. */
export function explainError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/user rejected|denied|rejected the request/i.test(msg)) return 'Request cancelled in your wallet.';
  if (/does not exist/i.test(msg)) {
    return 'This wallet has no Hyperliquid account yet. Deposit USDC on Hyperliquid first, then try again.';
  }
  if (/extra agent|too many/i.test(msg)) {
    return 'This account already has the maximum number of API wallets. Remove one on Hyperliquid (More → API) and try again.';
  }
  if (/insufficient margin/i.test(msg)) return 'Not enough free margin for this order.';
  if (/minimum value|\$10/i.test(msg)) return 'Orders must be worth at least $10.';
  if (/could not immediately match|no resting/i.test(msg)) {
    return 'The order could not fill at this price. Try again or widen slippage.';
  }
  if (/reduce only/i.test(msg)) return 'A reduce-only order cannot increase your position.';
  const first = msg.split('\n')[0] ?? msg;
  return first.length > 180 ? `${first.slice(0, 180)}…` : first;
}

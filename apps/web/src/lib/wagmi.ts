import { defineChain } from 'viem';
import { createConfig, http } from 'wagmi';
import { arbitrum, base, mainnet } from 'wagmi/chains';
import { injected } from 'wagmi/connectors';

const HYPE = { name: 'HYPE', symbol: 'HYPE', decimals: 18 } as const;

export const hyperEvm = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: HYPE,
  rpcUrls: { default: { http: ['https://rpc.hyperliquid.xyz/evm'] } },
});

/** Where $PARRY lives. Reads only; Parry never asks a wallet to switch here. */
export const elysium = defineChain({
  id: 99901,
  name: 'Elysium',
  nativeCurrency: HYPE,
  rpcUrls: { default: { http: ['https://rpc.montramarkets.xyz'] } },
});

/**
 * Hyperliquid actions are signed off-chain, so the wallet can sit on any of
 * these. Browser wallets are discovered automatically (EIP-6963).
 */
export const wagmiConfig = createConfig({
  chains: [arbitrum, hyperEvm, elysium, mainnet, base],
  connectors: [injected()],
  transports: {
    [arbitrum.id]: http(),
    [hyperEvm.id]: http(),
    [elysium.id]: http(),
    [mainnet.id]: http(),
    [base.id]: http(),
  },
  ssr: true,
});

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig;
  }
}

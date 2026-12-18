'use client';

// First, before the adapter: its deposit code needs 64-bit reads on the browser's `Buffer`.
import '@/lib/venue/buffer-64';
import { DefaultSolanaWalletAdapter } from '@orderly.network/default-solana-adapter';
import {
  OrderlyConfigProvider,
  WalletConnectorContext,
  useAccount,
  type WalletConnectorContextState,
  type WalletState,
} from '@orderly.network/hooks';
import { ChainNamespace } from '@orderly.network/types';
import { WalletAdapterNetwork } from '@solana/wallet-adapter-base';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { BROKER_ID, IS_TESTNET, NETWORK, SOLANA_CHAIN_ID, SOLANA_RPC } from '@/lib/env';

const CLUSTER = IS_TESTNET ? WalletAdapterNetwork.Devnet : WalletAdapterNetwork.Mainnet;
const CHAIN = { id: SOLANA_CHAIN_ID, namespace: ChainNamespace.solana };

/**
 * Orderly's hooks read the connected wallet from a context of their own
 * design. This fills it from the standard Solana wallet layer, so the app
 * keeps its own connect button and the SDK needs none of its UI.
 */
function WalletBridge({ children }: { children: ReactNode }) {
  const { connection } = useConnection();
  const w = useWallet();

  const wallet = useMemo<WalletState | null>(() => {
    if (!w.connected || !w.publicKey || !w.wallet || !w.signMessage || !w.signTransaction) return null;
    return {
      label: w.wallet.adapter.name,
      icon: w.wallet.adapter.icon,
      provider: {
        connection,
        rpcUrl: SOLANA_RPC,
        publicKey: w.publicKey,
        network: CLUSTER,
        signMessage: w.signMessage,
        signTransaction: w.signTransaction,
        sendTransaction: w.sendTransaction,
      },
      accounts: [{ address: w.publicKey.toBase58() }],
      chains: [CHAIN],
    };
  }, [connection, w.connected, w.publicKey, w.wallet, w.signMessage, w.signTransaction, w.sendTransaction]);

  const value = useMemo<WalletConnectorContextState>(
    () => ({
      connect: async () => {
        await w.connect();
        return [];
      },
      disconnect: async () => {
        await w.disconnect();
        return [];
      },
      connecting: w.connecting,
      // One chain only: there is nothing to switch to.
      setChain: async () => ({ success: true }) as never,
      chains: [],
      wallet,
      connectedChain: wallet ? CHAIN : null,
      settingChain: false,
      namespace: wallet ? ChainNamespace.solana : null,
    }),
    [w, wallet],
  );

  return <WalletConnectorContext.Provider value={value}>{children}</WalletConnectorContext.Provider>;
}

/** Tells Orderly's account object which wallet is connected, and when it leaves. */
function AccountBinder() {
  const { connection } = useConnection();
  const w = useWallet();
  const { account } = useAccount();
  const address = w.connected && w.publicKey ? w.publicKey.toBase58() : null;

  useEffect(() => {
    if (!address || !w.wallet || !w.publicKey || !w.signMessage || !w.signTransaction) {
      if (account.address) account.disconnect().catch(() => undefined);
      return;
    }
    if (account.address === address) return;
    void account
      .setAddress(address, {
        provider: {
          connection,
          rpcUrl: SOLANA_RPC,
          publicKey: w.publicKey,
          network: CLUSTER,
          signMessage: w.signMessage,
          signTransaction: w.signTransaction,
          sendTransaction: w.sendTransaction,
        },
        chain: CHAIN,
        wallet: { name: w.wallet.adapter.name },
      })
      .catch(() => undefined);
  }, [account, address, connection, w.wallet, w.publicKey, w.signMessage, w.signTransaction, w.sendTransaction]);

  return null;
}

/**
 * Orderly's SDK, set to one network, around the parts of a page that trade.
 *
 * It is not put around the whole site on purpose, for two reasons. The SDK's
 * provider shows nothing at all until it has run in a browser, so anything
 * inside it is missing from the page the server sends: wrapped around
 * everything, every page would arrive blank. And the SDK is large: kept in
 * this file, only pages that trade download it.
 *
 * Use it inside a component that already waits for the browser, and show a
 * placeholder until then. The account it manages outlives the provider, so
 * leaving a trading page and coming back does not ask the wallet for anything
 * again.
 */
export function OrderlyProviders({ children }: { children: ReactNode }) {
  const [adapters] = useState(() => [new DefaultSolanaWalletAdapter()]);
  return (
    <WalletBridge>
      <OrderlyConfigProvider brokerId={BROKER_ID} networkId={NETWORK} walletAdapters={adapters}>
        <AccountBinder />
        {children}
      </OrderlyConfigProvider>
    </WalletBridge>
  );
}

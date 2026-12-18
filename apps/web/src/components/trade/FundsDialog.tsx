'use client';

import { useAccount, useChains, useDeposit, useWithdraw } from '@orderly.network/hooks';
import type { API } from '@orderly.network/types';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Modal, Tabs } from '@/components/ui/primitives';
import { BROKER_ID, IS_TESTNET, NETWORK, SOLANA_CHAIN_ID, explorerTx } from '@/lib/env';
import { fmtUsd, shortAddr, toneOf } from '@/lib/format';
import { plural, type Rules } from '@/lib/rules';
import { expectBalanceChange } from '@/lib/venue/balance';
import { explainError } from '@/lib/venue/errors';

export type FundsTab = 'deposit' | 'withdraw';

/**
 * A deposit the dialog opens with already typed, and one sentence on where the
 * figure came from. It is a suggestion: the field stays editable and nothing is
 * sent until the button is pressed and the wallet signs.
 */
export interface DepositSuggestion {
  /** USDC, as it should appear in the field. */
  amount: string;
  why: string;
}

/** Orderly's own tap for play money on its test network. It pays straight into the trading account. */
const TEST_FAUCET = 'https://testnet-operator-sol.orderly.org/v1/faucet/usdc';

interface UsdcOnSolana {
  mint: string | undefined;
  decimals: number;
  withdrawFee: number;
}

/** Where USDC lives on the Solana network this site is set to, as Orderly lists it. */
function useUsdcOnSolana(): UsdcOnSolana {
  const [chains] = useChains(NETWORK);
  return useMemo(() => {
    const list = (Array.isArray(chains) ? chains : []) as API.Chain[];
    const chain = list.find((c) => c.network_infos?.chain_id === SOLANA_CHAIN_ID);
    const token = chain?.token_infos?.find((t) => t.symbol === 'USDC') as
      | (API.TokenInfo & { withdrawal_fee?: number })
      | undefined;
    return {
      mint: token?.address,
      decimals: token?.decimals ?? token?.token_decimal ?? 6,
      withdrawFee: token?.withdrawal_fee ?? chain?.network_infos?.withdrawal_fee ?? 1,
    };
  }, [chains]);
}

function cleanUsd(raw: string): string {
  const s = raw.replace(/,/g, '.').replace(/[^\d.]/g, '');
  const [whole = '', ...rest] = s.split('.');
  return rest.length === 0 ? whole : `${whole}.${rest.join('').slice(0, 6)}`;
}

function AmountField({
  value,
  onChange,
  onMax,
  aside,
}: {
  value: string;
  onChange: (v: string) => void;
  onMax: () => void;
  aside: ReactNode;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-3 px-1">
        <span className="text-[12px] font-medium text-ink-500">Amount</span>
        <span className="num truncate text-[11.5px] text-ink-500">{aside}</span>
      </div>
      <div className="flex h-14 items-center rounded-[16px] bg-paper-750 pr-2 pl-4 transition-[background-color,box-shadow] focus-within:bg-paper-850 focus-within:ring-2 focus-within:ring-brand/30">
        <input
          inputMode="decimal"
          autoComplete="off"
          autoFocus
          aria-label="Amount in USDC"
          placeholder="0.00"
          value={value}
          onChange={(e) => onChange(cleanUsd(e.target.value))}
          className="num min-w-0 flex-1 bg-transparent text-xl font-semibold text-ink-100 placeholder:font-medium placeholder:text-ink-500 focus:outline-none"
        />
        <span className="mr-2.5 text-[12.5px] font-medium text-ink-400">USDC</span>
        <button
          type="button"
          onClick={onMax}
          className="h-9 rounded-full bg-paper-850 px-3.5 text-[12px] font-medium text-ink-300 shadow-soft transition-colors hover:text-ink-100"
        >
          Max
        </button>
      </div>
    </div>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[12.5px]">
      <span className="text-ink-500">{label}</span>
      <span className="num text-ink-200">{children}</span>
    </div>
  );
}

function Done({ title, children, sig }: { title: string; children: ReactNode; sig?: string }) {
  return (
    <div className="rounded-[16px] bg-mint px-4 py-3.5">
      <p className="text-[13.5px] font-semibold text-mint-ink">{title}</p>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-300">{children}</p>
      {sig && (
        <a
          href={explorerTx(sig)}
          target="_blank"
          rel="noreferrer"
          className="mt-2.5 inline-flex h-8 items-center gap-1 rounded-full bg-paper-850 px-3 text-[12px] font-medium text-ink-200 shadow-soft transition-colors hover:text-ink-100"
        >
          View transaction
          <ArrowUpRight size={11} />
        </a>
      )}
    </div>
  );
}

/** Pulls a transaction signature out of whatever the SDK returned, if there is one. */
function signatureOf(result: unknown): string | undefined {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const r = result as { hash?: unknown; signature?: unknown; txId?: unknown };
    for (const v of [r.signature, r.hash, r.txId]) if (typeof v === 'string' && v.length > 40) return v;
  }
  return undefined;
}

/** What Orderly's test tap answered, as one short sentence. Its own errors are long and written for its operators. */
function tapAnswer(message: string | undefined): string {
  if (!message) return 'Orderly’s test tap is not paying out right now.';
  if (/failed with err|faucet error/i.test(message)) {
    return 'Orderly’s test tap could not pay out. It is often empty: try again later.';
  }
  const first = message.split('\n')[0]!.trim();
  return `Orderly’s test tap said: ${first.length > 120 ? `${first.slice(0, 117)}…` : first}`;
}

function Deposit({ address, usdc, suggestion }: { address: string; usdc: UsdcOnSolana; suggestion?: DepositSuggestion }) {
  const { balance, quantity, setQuantity, depositFee, deposit } = useDeposit({
    address: usdc.mint,
    decimals: usdc.decimals,
    srcChainId: SOLANA_CHAIN_ID,
    srcToken: 'USDC',
    // Same token in and out: without this the SDK looks for a swap route instead of the vault.
    dstToken: 'USDC',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ amount: string; sig?: string } | null>(null);
  const [tap, setTap] = useState<'idle' | 'busy' | 'ok' | string>('idle');

  // The suggested amount is typed once, as the dialog opens. After that the field is the trader's.
  const typed = useRef(false);
  useEffect(() => {
    if (typed.current || !suggestion) return;
    typed.current = true;
    setQuantity(suggestion.amount);
  }, [suggestion, setQuantity]);

  const wallet = balance == null ? null : Number(balance);
  const amount = Number(quantity) || 0;
  const tooMuch = wallet != null && amount > wallet;
  const feeSol = Number(depositFee) / 1e9;

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await deposit();
      expectBalanceChange();
      setDone({ amount: quantity, sig: signatureOf(result) });
      setQuantity('');
    } catch (e) {
      setError(explainError(e, 'The deposit did not go through.'));
    } finally {
      setBusy(false);
    }
  };

  const drip = async () => {
    setTap('busy');
    try {
      const res = await fetch(TEST_FAUCET, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user_address: address, broker_id: BROKER_ID }),
      });
      const j = (await res.json().catch(() => null)) as { success?: boolean; message?: string } | null;
      if (res.ok && j?.success !== false) {
        expectBalanceChange();
        setTap('ok');
      } else setTap(tapAnswer(j?.message));
    } catch {
      setTap('Orderly’s test tap could not be reached.');
    }
  };

  return (
    <div>
      {done ? (
        <Done title={`${done.amount} USDC is on its way`} sig={done.sig}>
          It usually shows in your trading balance within a minute. The transaction has to be seen by Orderly before it
          counts as margin.
        </Done>
      ) : (
        <p className="text-[13px] leading-relaxed text-ink-400">
          Moves USDC from your Solana wallet into your trading account on Orderly. You can withdraw it again at any time.
        </p>
      )}

      {suggestion && !done && (
        <p className="mt-3 rounded-[16px] bg-butter px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-200">{suggestion.why}</p>
      )}

      <div className="mt-4">
        <AmountField
          value={quantity}
          onChange={(v) => {
            setError(null);
            setDone(null);
            setQuantity(v);
          }}
          onMax={() => wallet != null && setQuantity(String(wallet))}
          aside={<>In wallet {wallet == null ? '—' : fmtUsd(wallet).replace('$', '')} USDC</>}
        />
      </div>

      <div className="mt-4 space-y-2 px-1">
        <Line label="Network and bridge fee">
          {depositFee > 0n ? `≈ ${feeSol.toFixed(5)} SOL` : amount > 0 ? 'Working it out…' : '—'}
        </Line>
        <Line label="Arrives">Usually under a minute</Line>
      </div>

      {(error || tooMuch) && (
        <p className="mt-3 text-[13px] leading-snug text-down" role="alert">
          {error ?? 'That is more USDC than this wallet holds.'}
        </p>
      )}

      <Button
        className="mt-5"
        variant="primary"
        size="lg"
        block
        loading={busy}
        disabled={!(amount > 0) || tooMuch || !usdc.mint}
        onClick={() => void send()}
      >
        Deposit{amount > 0 ? ` ${quantity} USDC` : ''}
      </Button>

      {IS_TESTNET && (
        <div className="mt-4 rounded-[16px] bg-butter/70 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-400">
          <span className="font-semibold text-butter-ink">Test network.</span> Nothing here is real
          money.{' '}
          {tap === 'ok' ? (
            <span className="text-up">Test USDC requested. It lands in your trading balance in about a minute.</span>
          ) : (
            <button
              type="button"
              disabled={tap === 'busy'}
              onClick={() => void drip()}
              className="text-ink-200 underline decoration-paper-500 underline-offset-4 hover:decoration-brand disabled:opacity-50"
            >
              {tap === 'busy' ? 'Asking…' : 'Get test USDC from Orderly'}
            </button>
          )}
          {tap !== 'idle' && tap !== 'busy' && tap !== 'ok' && <span className="mt-1 block text-warn">{tap}</span>}
        </div>
      )}
    </div>
  );
}

function Withdraw({ address, usdc, book }: { address: string; usdc: UsdcOnSolana; book: Rules }) {
  const { account } = useAccount();
  const { withdraw, maxAmount, unsettledPnL } = useWithdraw({
    srcChainId: SOLANA_CHAIN_ID,
    token: 'USDC',
    decimals: usdc.decimals,
  });
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const amount = Number(value) || 0;
  const max = Math.max(0, Math.floor((maxAmount || 0) * 1e6) / 1e6);
  const tooMuch = amount > max;
  const tooSmall = amount > 0 && amount <= usdc.withdrawFee;
  const receive = Math.max(0, amount - usdc.withdrawFee);

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = (await withdraw({
        chainId: SOLANA_CHAIN_ID,
        token: 'USDC',
        amount: value,
        allowCrossChainWithdraw: false,
      })) as { success?: boolean; message?: string } | undefined;
      if (res && res.success === false) throw new Error(res.message || 'Orderly did not accept the withdrawal.');
      expectBalanceChange(60_000);
      setDone(value);
      setValue('');
    } catch (e) {
      setError(explainError(e, 'The withdrawal did not go through.'));
    } finally {
      setBusy(false);
    }
  };

  const settle = async () => {
    setSettling(true);
    setError(null);
    try {
      await account.settle();
      expectBalanceChange(30_000);
    } catch (e) {
      setError(explainError(e, 'Could not settle.'));
    } finally {
      setSettling(false);
    }
  };

  return (
    <div>
      {done ? (
        <Done title={`${done} USDC is on its way to your wallet`}>
          Withdrawals usually reach the wallet within a few minutes. Orderly keeps {usdc.withdrawFee} USDC of it as its
          fee.
        </Done>
      ) : (
        <p className="text-[13px] leading-relaxed text-ink-400">
          Sends USDC from your trading account back to <span className="num text-ink-200">{shortAddr(address, 4, 4)}</span>.
          Your wallet signs the request; no trading key can do this.
        </p>
      )}

      <div className="mt-4">
        <AmountField
          value={value}
          onChange={(v) => {
            setError(null);
            setDone(null);
            setValue(v);
          }}
          onMax={() => setValue(max > 0 ? String(max) : '')}
          aside={<>Free to withdraw {fmtUsd(max).replace('$', '')} USDC</>}
        />
      </div>

      <div className="mt-4 space-y-2 px-1">
        <Line label="Orderly’s fee">{usdc.withdrawFee} USDC</Line>
        <Line label="You receive">{amount > 0 ? `${receive.toLocaleString('en-US', { maximumFractionDigits: 6 })} USDC` : '—'}</Line>
        {Math.abs(unsettledPnL) >= 0.01 && (
          <Line label="Profit or loss not yet settled">
            <span className={toneOf(unsettledPnL)}>{fmtUsd(unsettledPnL, { sign: true })}</span>
            <button
              type="button"
              disabled={settling}
              onClick={() => void settle()}
              className="ml-2 font-sans text-ink-200 underline decoration-paper-500 underline-offset-4 hover:decoration-brand disabled:opacity-50"
            >
              {settling ? 'Settling…' : 'Settle'}
            </button>
          </Line>
        )}
      </div>

      <p className="mt-4 rounded-[16px] bg-iris px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-300">
        Withdrawing within {plural(book.cfg.postRescueWatchHours, 'hour')} of a rescue suspends cover for{' '}
        {plural(book.cfg.suspensionDays, 'day')}. A rescue is margin for the position, not money to take out.
      </p>

      {(error || tooMuch || tooSmall) && (
        <p className="mt-3 text-[13px] leading-snug text-down" role="alert">
          {error ??
            (tooMuch
              ? 'That is more than is free to withdraw. Margin behind open positions stays put.'
              : `The amount has to be more than the ${usdc.withdrawFee} USDC fee.`)}
        </p>
      )}

      <Button
        className="mt-5"
        variant="primary"
        size="lg"
        block
        loading={busy}
        disabled={!(amount > 0) || tooMuch || tooSmall}
        onClick={() => void send()}
      >
        Withdraw{amount > 0 ? ` ${value} USDC` : ''}
      </Button>
    </div>
  );
}

/** Moving USDC between the Solana wallet and the trading account. */
export function FundsDialog({
  open,
  tab,
  onTab,
  onClose,
  address,
  book,
  suggestion,
}: {
  open: boolean;
  tab: FundsTab;
  onTab: (t: FundsTab) => void;
  onClose: () => void;
  address: string | undefined;
  book: Rules;
  /** Set when the dialog is opened to add margin: the deposit tab starts with this amount typed. */
  suggestion?: DepositSuggestion;
}) {
  const usdc = useUsdcOnSolana();
  return (
    <Modal open={open} onClose={onClose} title="Trading balance" width={440}>
      <Tabs
        className="mb-4"
        value={tab}
        onChange={onTab}
        tabs={[
          { id: 'deposit', label: 'Deposit' },
          { id: 'withdraw', label: 'Withdraw' },
        ]}
      />
      {/* Mounted only while open and connected: each opening starts clean, and the hooks have a wallet to ask. */}
      {open && address ? (
        tab === 'deposit' ? (
          <Deposit key="deposit" address={address} usdc={usdc} suggestion={suggestion} />
        ) : (
          <Withdraw key="withdraw" address={address} usdc={usdc} book={book} />
        )
      ) : (
        <p className="text-[13px] text-ink-400">Connect a wallet first.</p>
      )}
    </Modal>
  );
}

'use client';

import { AccountLayout, MINT_SIZE, MintLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { useConnection, useWallet as useSolanaWallet } from '@solana/wallet-adapter-react';
import { Keypair, PublicKey } from '@solana/web3.js';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { BRAND, launchMessage } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Pill } from '@/components/ui/primitives';
import { IS_TESTNET, KEEPER_URL, NETWORK, SITE_URL, explorerAddress, explorerTx } from '@/lib/env';
import { cx, fmtUsd } from '@/lib/format';
import { getLaunch, sendLaunch } from '@/lib/keeper';
import { LAMPORTS, formatUnits, parseUnits } from '@/lib/launch/amounts';
import {
  DECIMALS,
  FEE_BPS,
  GRADUATION_CAP_USD,
  START_CAP_USD,
  SUPPLY,
  SUPPLY_RAW,
  createSettingsInstructions,
  curveAddressOf,
  firstBuyTokens,
  graduateInstructions,
  graduatedPoolAddressOf,
  graduationLamports,
  launchInstructions,
  readCurve,
  readSettings,
} from '@/lib/launch/curve';
import { checkPool, positionsOf } from '@/lib/launch/pool';
import { follow, prepare } from '@/lib/launch/send';
import { usePublicMarkets } from '@/lib/venue/public';
import { SOLANA_ADDRESS } from '@/lib/wallet';

/* ------------------------- what this browser remembers ------------------------ */

/**
 * Public addresses only, kept so a reload in the middle of a launch picks up
 * where it was. Each is written down BEFORE its transaction is sent, and is
 * believed only once the chain shows it.
 */
interface Saved {
  /** The curve's settings account. */
  config?: string;
  configSig?: string;
  mint?: string;
  /** The curve itself: the account the token trades against until it graduates. */
  curve?: string;
  launchSig?: string;
}

const STORE = `mayday.launch.${NETWORK}`;

function load(): Saved {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(STORE) ?? '{}');
    return typeof v === 'object' && v !== null ? (v as Saved) : {};
  } catch {
    return {};
  }
}

/* --------------------------------- small parts -------------------------------- */

function Card({ step, title, done, children }: { step: number; title: string; done?: boolean; children: ReactNode }) {
  return (
    <section className="plate mt-6 p-6 sm:p-7">
      <div className="flex items-center gap-3">
        <span className={cx('num flex h-7 w-7 items-center justify-center rounded-full text-[13px]', done ? 'bg-up/12 text-up' : 'bg-deep-750 text-chalk-300')}>
          {done ? '✓' : step}
        </span>
        <h2 className="display text-xl text-chalk-100">{title}</h2>
        {done && <Pill tone="ok">Done</Pill>}
      </div>
      <div className="mt-5">{children}</div>
    </section>
  );
}

function Field({
  label,
  hint,
  value,
  onChange,
  unit,
  mono,
  disabled,
  placeholder,
}: {
  label: string;
  hint?: ReactNode;
  value: string;
  onChange: (v: string) => void;
  unit?: string;
  mono?: boolean;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className="eyebrow">{label}</span>
      <span className="mt-1.5 flex h-11 items-center rounded-sm border border-deep-600 bg-deep-900 px-3 transition-colors focus-within:border-signal">
        <input
          autoComplete="off"
          spellCheck={false}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          className={cx('min-w-0 flex-1 bg-transparent text-[15px] text-chalk-100 placeholder:text-chalk-500 focus:outline-none disabled:text-chalk-500', mono && 'num')}
        />
        {unit && <span className="ml-2 text-xs font-medium text-chalk-400">{unit}</span>}
      </span>
      {hint && <span className="mt-1.5 block text-xs leading-relaxed text-chalk-500">{hint}</span>}
    </label>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="text-xs font-medium text-chalk-400 hover:text-chalk-100"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function AddressRow({ label, address }: { label: string; address: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-deep-700 py-3 first:border-t-0">
      <span className="text-sm text-chalk-400">{label}</span>
      <span className="flex min-w-0 items-center gap-3">
        <a href={explorerAddress(address)} target="_blank" rel="noreferrer" className="num flex min-w-0 items-center gap-1 truncate text-[13px] text-chalk-100 hover:text-signal-400">
          <span className="truncate">{address}</span>
          <ArrowUpRight />
        </a>
        <CopyButton text={address} />
      </span>
    </div>
  );
}

function Fact({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2 text-sm text-chalk-300">
      <span className={cx('mt-0.5 text-xs', ok ? 'text-up' : 'text-down')}>{ok ? '✓' : '✕'}</span>
      <span>{children}</span>
    </li>
  );
}

/** A small number in SOL or dollars, with enough digits to read. */
const small = (n: number): string => (n >= 1 ? n.toLocaleString('en-US', { maximumFractionDigits: 4 }) : n.toPrecision(4).replace(/\.?0+$/, ''));

/** What went wrong, as one plain sentence. */
function explain(e: unknown): string {
  const name = (e as { name?: string } | null)?.name ?? '';
  const msg = ((e as { message?: string } | null)?.message ?? String(e)).split('\n')[0] ?? '';
  if (name === 'WalletSignTransactionError' || name === 'WalletSendTransactionError') {
    if (/reject|denied|cancel/i.test(msg)) return 'You turned the request down in your wallet. Nothing was sent.';
    return `The wallet did not send it: ${msg.slice(0, 240)}`;
  }
  if (/reject|denied the request|user cancel/i.test(msg)) return 'You turned the request down in your wallet. Nothing was sent.';
  if (/403|429|Failed to fetch|NetworkError/i.test(msg)) {
    return 'The Solana RPC did not answer. The public one refuses browsers: set NEXT_PUBLIC_SOLANA_RPC to an RPC of your own and redeploy the site.';
  }
  return msg.slice(0, 400) || 'Something went wrong.';
}

/** True when the wallet's owner said no: the one failure after which it is certain nothing was sent. */
function refused(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name ?? '';
  const msg = (e as { message?: string } | null)?.message ?? String(e);
  return name === 'WalletSignTransactionError' || /reject|denied|cancel/i.test(msg);
}

/** A whole number of tokens, with commas. */
const tokens = (raw: bigint): string => formatUnits(raw - (raw % 10n ** BigInt(DECIMALS)), DECIMALS);
/** SOL to four places. */
const sol4 = (lamports: bigint): string => formatUnits(lamports - (lamports % 100_000n), LAMPORTS);
const NAME_MAX = 32;
const SYMBOL_MAX = 10;
const URI_MAX = 200;
const bytes = (s: string): number => new TextEncoder().encode(s).length;
/** What a launch costs on top of the first buy: the token's and the curve's accounts, and fees. Measured by simulation: about 0.02 SOL. */
const LAUNCH_SPARE = 40_000_000n;

/* ------------------------------ handing over to the keeper ------------------------------ */

/**
 * Step three: telling the keeper which token this is, with one press.
 *
 * The wallet signs a short message that names the token and its curve. It is
 * not a transaction: it moves nothing and costs nothing. The keeper takes the
 * launch only if that signature is the collector wallet's and the chain shows
 * the same curve, so nobody else can hand it a token.
 */
function KeeperHandover({ mint, curve, lines }: { mint: string | null; curve: string | null; lines: string | null }) {
  const { signMessage } = useSolanaWallet();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once a request is with the keeper: the time of the last refusal it had shown before, so only a newer one is ours.
  const [sentAfter, setSentAfter] = useState<number | null>(null);
  const status = useQuery({ queryKey: ['keeper', 'launch'], queryFn: getLaunch, refetchInterval: sentAfter !== null ? 2_000 : 10_000, retry: false });
  const s = status.data;

  const has = !!s?.configured;
  const done = has && s?.tokenAddress === mint && mint !== null;
  const refusal = s?.refused && sentAfter !== null && s.refused.curve === curve && s.refused.at > sentAfter ? s.refused.reason : null;
  const checking = sentAfter !== null && !has && !refusal;

  const send = async (): Promise<void> => {
    if (!mint || !curve) return;
    setError(null);
    if (!signMessage) {
      setError('This wallet cannot sign a message. Set the three lines below by hand instead.');
      return;
    }
    setBusy(true);
    try {
      const signature = await signMessage(new TextEncoder().encode(launchMessage(NETWORK, mint, curve)));
      let text = '';
      for (const b of signature) text += String.fromCharCode(b);
      const before = s?.refused?.at ?? 0;
      await sendLaunch({ token: mint, curve, signature: window.btoa(text) });
      setSentAfter(before);
      void status.refetch();
    } catch (e) {
      setError(refused(e) ? 'You turned the request down in your wallet. Nothing was sent.' : /Failed to fetch|NetworkError/i.test(String(e)) ? `The keeper's API did not answer at ${KEEPER_URL}.` : explain(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card step={3} title="Hand the token to the keeper" done={done}>
      {!mint || !curve ? (
        <p className="text-sm leading-relaxed text-chalk-500">Once the coin is launched, one press here tells the keeper which token it is. Nothing to paste into Dokploy.</p>
      ) : done ? (
        <>
          <ul className="space-y-1.5">
            <Fact ok>
              The keeper has the token{s?.source === 'settings' ? ', from its own settings' : ''}. It watches its holders and claims its fees from here on, and after graduation it finds the pool by itself.
            </Fact>
          </ul>
          <div className="mt-4">
            <AddressRow label="Token" address={mint} />
            <AddressRow label="Curve" address={curve} />
          </div>
        </>
      ) : (
        <>
          <p className="text-sm leading-relaxed text-chalk-400">
            Your wallet signs one short message that names the token and its curve. It is not a transaction: it moves nothing and costs nothing. The keeper takes the launch only
            with this wallet&rsquo;s signature and after finding the same curve on the chain, then starts watching holders by itself.
          </p>
          {status.isError ? (
            <p className="mt-4 text-sm text-warn">The keeper&rsquo;s API did not answer at {KEEPER_URL}. It has to be running before it can take the token.</p>
          ) : has ? (
            <p className="mt-4 text-sm text-down">The keeper already has another token ({s?.tokenAddress}). It keeps that one until its settings or its saved launch are changed by hand.</p>
          ) : s && !s.listening ? (
            <p className="mt-4 text-sm text-warn">The keeper will not take a launch yet. {s.notListening}</p>
          ) : null}
          {refusal && <p className="mt-4 text-sm text-down">The keeper did not take it. {refusal}</p>}
          {error && <p className="mt-4 text-sm text-down">{error}</p>}
          <div className="mt-5 flex flex-wrap items-center gap-4">
            <Button variant="primary" size="lg" loading={busy || checking} disabled={busy || checking || has || !s?.listening} onClick={() => void send()}>
              Save to the keeper
            </Button>
            {checking && <span className="text-sm text-chalk-400">The keeper is checking the chain. Right after a launch this can take a minute.</span>}
          </div>
          {lines && (
            <details className="mt-6">
              <summary className="cursor-pointer text-xs text-chalk-500 hover:text-chalk-200">Or set them by hand in Dokploy</summary>
              <p className="mt-3 text-sm leading-relaxed text-chalk-400">
                <span className="text-chalk-200">TOKEN_ADDRESS</span> goes into both <span className="text-chalk-200">keeper</span> and <span className="text-chalk-200">api</span>; the other two into{' '}
                <span className="text-chalk-200">keeper</span> only. Then redeploy both. Settings typed there win over a launch saved from here.
              </p>
              <pre className="num mt-3 overflow-x-auto rounded-lg bg-deep-900 p-4 text-[12.5px] leading-relaxed text-chalk-100">{lines}</pre>
              <div className="mt-3">
                <CopyButton text={lines} />
              </div>
            </details>
          )}
        </>
      )}
      {mint && (
        <div className="mt-5">
          <a className="text-xs text-chalk-400 hover:text-chalk-100" href={`https://jup.ag/swap?sell=So11111111111111111111111111111111111111112&buy=${mint}`} target="_blank" rel="noreferrer">
            Open the Buy link the site will use
          </a>
        </div>
      )}
      {IS_TESTNET && mint && <p className="mt-4 text-sm text-warn">This is the test network. A launch here is a rehearsal, not the live token.</p>}
    </Card>
  );
}

/* ---------------------------------- the console -------------------------------- */

type Busy = 'settings' | 'launch' | 'graduate';

export function LaunchConsole({ address }: { address: string }) {
  const { connection } = useConnection();
  const { sendTransaction } = useSolanaWallet();
  const { markets } = usePublicMarkets(30_000);
  const solUsd = markets?.find((m) => m.coin === 'SOL')?.markPx ?? null;

  const [saved, setSaved] = useState<Saved>(load);
  const save = useCallback((next: Saved) => {
    setSaved(next);
    try {
      window.localStorage.setItem(STORE, JSON.stringify(next));
    } catch {
      /* A browser that will not store it still works; only the reload-and-resume is lost. */
    }
  }, []);

  const [busy, setBusy] = useState<Busy | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<{ at: Busy; text: string } | null>(null);

  // The settings' form: the SOL price the two market caps are turned into SOL at. Empty means the live price.
  const [priceText, setPriceText] = useState('');
  // The launch's form.
  const [name, setName] = useState<string>(BRAND.name);
  const [symbol, setSymbol] = useState<string>(BRAND.ticker);
  const [uri, setUri] = useState(`${SITE_URL}/token.json`);
  const [firstBuy, setFirstBuy] = useState('');
  const [checked, setChecked] = useState(false);
  const [existing, setExisting] = useState('');
  const [showExisting, setShowExisting] = useState(false);

  /* ---- what the chain says, read again every few seconds ---- */
  const chain = useQuery({
    queryKey: ['launch', NETWORK, address, saved.config ?? '', saved.curve ?? ''],
    refetchInterval: 12_000,
    queryFn: async () => {
      const owner = new PublicKey(address);
      const sol = BigInt(await connection.getBalance(owner, 'confirmed'));
      const curve = saved.curve ? await readCurve(connection, new PublicKey(saved.curve)) : null;
      // A curve names its own settings; before there is one, the settings are the ones this browser made.
      const configKey = curve ? curve.config : (saved.config ?? null);
      const settings = configKey ? await readSettings(connection, new PublicKey(configKey), owner) : null;
      if (!curve) return { sol, configKey, settings, curve: null, token: null, pool: null, position: null };

      const mint = new PublicKey(curve.mint);
      const [mintInfo, mine] = await connection.getMultipleAccountsInfo([mint, getAssociatedTokenAddressSync(mint, owner)], 'confirmed');
      const m = mintInfo && mintInfo.owner.equals(TOKEN_PROGRAM_ID) && mintInfo.data.length === MINT_SIZE ? MintLayout.decode(mintInfo.data) : null;
      const token = m
        ? {
            supply: m.supply,
            canMint: m.mintAuthorityOption !== 0,
            canFreeze: m.freezeAuthorityOption !== 0,
            balance: mine && mine.owner.equals(TOKEN_PROGRAM_ID) ? AccountLayout.decode(mine.data).amount : 0n,
          }
        : null;
      if (!curve.graduated) return { sol, configKey, settings, curve, token, pool: null, position: null };

      const poolKey = graduatedPoolAddressOf(mint);
      const check = await checkPool(connection, poolKey, mint);
      const position = check ? ((await positionsOf(connection, poolKey, owner))[0] ?? null) : null;
      return { sol, configKey, settings, curve, token, pool: check ? { address: poolKey.toBase58(), ...check } : null, position };
    },
  });
  const c = chain.data;
  const settings = c?.settings ?? null;
  const curve = c?.curve ?? null;
  const token = c?.token ?? null;
  const pool = c?.pool ?? null;
  const position = c?.position ?? null;
  const configKey = c?.configKey ?? null;
  const refetch = chain.refetch;

  /** Sends one prepared transaction and follows it. `remember` is written down before it leaves, `forget` restores what was there. */
  const run = async (at: Busy, what: string, build: () => Promise<{ send: () => Promise<{ sig: string; lastValid: number }>; onSent: (sig: string) => void; forget: () => void }>) => {
    setBusy(at);
    setError(null);
    setNote('Building and simulating the transaction…');
    let asked = false;
    let forget: (() => void) | null = null;
    try {
      const b = await build();
      forget = b.forget;
      setNote('Approve it in your wallet.');
      asked = true;
      const { sig, lastValid } = await b.send();
      b.onSent(sig);
      setNote('Sent. Waiting for the chain to confirm it…');
      const out = await follow(connection, sig, lastValid);
      if (out === 'failed') throw new Error(`The transaction failed on chain. ${what} Only the network fee was spent.`);
      if (out === 'expired') throw new Error(`The transaction did not land in time and never will. ${what} Try again.`);
    } catch (e) {
      // Stopped before the wallet was asked, or turned down in the wallet: nothing is on its way, so the address is forgotten.
      // After any other failure it may still land, so it is kept and the chain is watched for it.
      if (forget && (!asked || refused(e))) forget();
      setError({ at, text: explain(e) });
    } finally {
      setBusy(null);
      setNote(null);
      void refetch();
    }
  };

  /* ---- step 1: the curve's settings ---- */
  const typedPrice = priceText.trim() === '' ? null : Number(priceText.replace(/[$,\s]/g, ''));
  const price = typedPrice ?? solUsd;
  const priceProblem = price === null ? 'Waiting for the SOL price…' : !Number.isFinite(price) || price <= 0 ? 'The SOL price is not a number.' : null;
  const plan = useMemo(() => {
    if (price === null || !Number.isFinite(price) || price <= 0) return null;
    try {
      return { startSol: START_CAP_USD / price, endSol: GRADUATION_CAP_USD / price, buysLamports: graduationLamports(price) };
    } catch {
      return null;
    }
  }, [price]);
  // How far the live SOL price has carried the starting market cap from the $2,500 the settings were made for.
  const startUsdNow = settings && solUsd ? settings.startCapSol * solUsd : null;
  const drifted = startUsdNow !== null && Math.abs(startUsdNow / START_CAP_USD - 1) > 0.1;

  const createSettings = (): Promise<void> =>
    run('settings', 'No settings were created.', async () => {
      if (price === null || priceProblem) throw new Error(priceProblem ?? 'The SOL price is missing.');
      const owner = new PublicKey(address);
      const key = Keypair.generate();
      const prepared = await prepare(connection, owner, await createSettingsInstructions(connection, { wallet: owner, config: key.publicKey, solUsd: price }));
      // The new account's own key signs once, to claim its address. After that it has no power over anything.
      prepared.tx.sign([key]);
      // Written down before it is sent, so a reload cannot lose track of it.
      save({ config: key.publicKey.toBase58() });
      return {
        send: async () => ({ sig: await sendTransaction(prepared.tx, connection, { preflightCommitment: 'confirmed', maxRetries: 5 }), lastValid: prepared.lastValidBlockHeight }),
        onSent: (sig) => save({ config: key.publicKey.toBase58(), configSig: sig }),
        forget: () => save({}),
      };
    });

  /* ---- step 2: the launch ---- */
  const buyLamports = firstBuy.trim() === '' ? 0n : parseUnits(firstBuy, LAMPORTS);
  const buyGets = settings && buyLamports !== null && buyLamports > 0n ? firstBuyTokens(settings, buyLamports) : 0n;
  let launchProblem: string | null = null;
  if (!settings) launchProblem = 'Create the settings first.';
  else if (settings.problem) launchProblem = settings.problem;
  else if (!name.trim() || bytes(name.trim()) > NAME_MAX) launchProblem = `The name must be 1 to ${NAME_MAX} characters.`;
  else if (!symbol.trim() || bytes(symbol.trim()) > SYMBOL_MAX) launchProblem = `The symbol must be 1 to ${SYMBOL_MAX} characters.`;
  else if (!/^https:\/\/\S+$/.test(uri.trim()) || bytes(uri.trim()) > URI_MAX) launchProblem = `The description link must be an https address of at most ${URI_MAX} characters.`;
  else if (buyLamports === null || buyLamports < 0n) launchProblem = 'The first buy is not a number.';
  else if ((buyLamports * BigInt(10_000 - FEE_BPS)) / 10_000n >= settings.thresholdLamports) {
    launchProblem = `A first buy that large would buy the whole curve. It completes at about ${sol4(settings.thresholdLamports)} SOL.`;
  } else if (c && buyLamports + LAUNCH_SPARE > c.sol) {
    launchProblem = `Your wallet holds ${sol4(c.sol)} SOL. The launch needs the first buy and about 0.04 more for rent and fees.`;
  } else if (!checked) launchProblem = 'Tick the box to say you have checked the details.';

  const launch = (): Promise<void> =>
    run('launch', 'No coin was launched.', async () => {
      if (!configKey || !settings || launchProblem || buyLamports === null) throw new Error(launchProblem ?? 'The settings are missing.');
      const owner = new PublicKey(address);
      const config = new PublicKey(configKey);
      const mintKey = Keypair.generate();
      const curveKey = curveAddressOf(mintKey.publicKey, config);
      const prepared = await prepare(
        connection,
        owner,
        await launchInstructions(connection, { wallet: owner, config, mint: mintKey.publicKey, name: name.trim(), symbol: symbol.trim(), uri: uri.trim(), firstBuyLamports: buyLamports }),
      );
      // The new token's own key signs once, to claim its address. After this transaction it has no power over the token.
      prepared.tx.sign([mintKey]);
      const before = saved;
      const next = { ...saved, config: configKey, mint: mintKey.publicKey.toBase58(), curve: curveKey.toBase58() };
      save(next);
      return {
        send: async () => ({ sig: await sendTransaction(prepared.tx, connection, { preflightCommitment: 'confirmed', maxRetries: 5 }), lastValid: prepared.lastValidBlockHeight }),
        onSent: (sig) => save({ ...next, launchSig: sig }),
        forget: () => save(before),
      };
    });

  const useExisting = (): void => {
    const v = existing.trim();
    if (!SOLANA_ADDRESS.test(v)) {
      setError({ at: 'launch', text: 'That is not a Solana address.' });
      return;
    }
    setError(null);
    save({ curve: v });
  };

  /* ---- after the launch ---- */
  const complete = !!curve && !!settings && curve.reserveLamports >= settings.thresholdLamports;
  const progress = curve && settings && settings.thresholdLamports > 0n ? Math.min(100, (Number(curve.reserveLamports) / Number(settings.thresholdLamports)) * 100) : null;

  const graduate = (): Promise<void> =>
    run('graduate', 'The coin has not moved.', async () => {
      if (!saved.curve) throw new Error('There is no curve to graduate.');
      const owner = new PublicKey(address);
      const built = await graduateInstructions(connection, owner, new PublicKey(saved.curve));
      const prepared = await prepare(connection, owner, built.instructions);
      prepared.tx.sign(built.signers);
      return {
        send: async () => ({ sig: await sendTransaction(prepared.tx, connection, { preflightCommitment: 'confirmed', maxRetries: 5 }), lastValid: prepared.lastValidBlockHeight }),
        onSent: () => undefined,
        forget: () => undefined,
      };
    });

  const lines = curve && saved.curve ? `TOKEN_ADDRESS=${curve.mint}\nCURVE_ADDRESS=${saved.curve}\nCOLLECTOR_ADDRESS=${address}` : null;
  // A curve this browser started, or was given, that the chain does not show (yet).
  const unseen = !!saved.curve && !!c && !curve && busy !== 'launch';
  const wrongWallet = !!settings && settings.feeClaimer !== address;

  return (
    <>
      <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-chalk-400">
        <span>
          Wallet <span className="num text-chalk-100">{address}</span>
        </span>
        <span>
          Holds <span className="num text-chalk-100">{c ? `${sol4(c.sol)} SOL` : '…'}</span>
        </span>
        {chain.isError && <span className="text-down">{explain(chain.error)}</span>}
      </div>

      {/* ----------------------------- 1. the settings ----------------------------- */}
      <Card step={1} title="Set the curve" done={!!settings && !settings.problem}>
        <ul className="space-y-1.5">
          <Fact ok>
            Paired with SOL, on a Meteora bonding curve. It starts at a ${START_CAP_USD.toLocaleString('en-US')} market cap and graduates to its own pool at $
            {GRADUATION_CAP_USD.toLocaleString('en-US')}.
          </Fact>
          <Fact ok>
            {FEE_BPS / 100}% fee on every buy and sell, taken in SOL, before and after graduation. Meteora keeps a fifth of it; the rest is this wallet’s to claim.
          </Fact>
          <Fact ok>
            The fee is the same {FEE_BPS / 100}% from the first second: there is no higher fee at the start. Your own first buy is made in the launch itself, ahead of everyone.
          </Fact>
          <Fact ok>
            {SUPPLY.toLocaleString('en-US')} tokens, all of them inside the curve at the start. Nobody can mint more, freeze an account, or change the name.
          </Fact>
          <Fact ok>At graduation all of the liquidity is locked for good. Nobody can take it out, you included; its fees keep coming to this wallet.</Fact>
        </ul>

        {settings ? (
          <div className="mt-5">
            {configKey && <AddressRow label="Settings address" address={configKey} />}
            <ul className="mt-3 space-y-1.5">
              <Fact ok={!settings.problem}>
                {settings.problem ??
                  `Starts at ${small(settings.startCapSol)} SOL and graduates at ${small(settings.graduationCapSol)} SOL, after about ${sol4(settings.thresholdLamports)} SOL of buys.`}
              </Fact>
              {startUsdNow !== null && (
                <Fact ok={!drifted || !!curve}>
                  At today’s SOL price that is a start of {fmtUsd(startUsdNow, { decimals: 0 })} and a graduation at {fmtUsd(settings.graduationCapSol * (solUsd ?? 0), { decimals: 0 })}.
                  {drifted && !curve && ' SOL has moved since these settings were made: make new ones to start at $2,500 again.'}
                </Fact>
              )}
            </ul>
            <div className="mt-4 flex flex-wrap items-center gap-4 text-xs">
              {saved.configSig && (
                <a className="text-chalk-400 hover:text-chalk-100" href={explorerTx(saved.configSig)} target="_blank" rel="noreferrer">
                  See the transaction
                </a>
              )}
              {!curve && busy === null && (
                <button type="button" className="text-chalk-500 hover:text-chalk-200" onClick={() => save({})}>
                  Make new settings
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <Field
                label="SOL price"
                value={priceText}
                onChange={setPriceText}
                disabled={busy !== null}
                mono
                unit="USD"
                placeholder={solUsd ? solUsd.toFixed(2) : '…'}
                hint="The two market caps are turned into SOL at this price, once. Leave it empty to use the live price."
              />
              <div className="rounded-lg bg-deep-900 p-4">
                <div className="eyebrow">In SOL, at that price</div>
                <div className="num mt-1 text-sm leading-relaxed text-chalk-100">
                  {plan ? (
                    <>
                      Starts at {small(plan.startSol)} SOL
                      <br />
                      Graduates at {small(plan.endSol)} SOL
                      <br />
                      After about {sol4(plan.buysLamports)} SOL of buys
                    </>
                  ) : (
                    '–'
                  )}
                </div>
              </div>
            </div>
            {saved.config && c && busy !== 'settings' && (
              <p className="mt-4 text-sm leading-relaxed text-warn">
                Settings were started from this browser and the chain does not show them. If you approved them a moment ago, wait a minute before trying again.
              </p>
            )}
            {(error?.at === 'settings' || (priceProblem && priceText.trim() !== '')) && (
              <p className="mt-4 text-sm leading-relaxed text-down">{error?.at === 'settings' ? error.text : priceProblem}</p>
            )}
            <div className="mt-5 flex flex-wrap items-center gap-4">
              <Button variant="primary" size="lg" loading={busy === 'settings'} disabled={!!priceProblem || busy !== null} onClick={() => void createSettings()}>
                Create the settings
              </Button>
              {busy === 'settings' && note && <span className="text-sm text-chalk-400">{note}</span>}
            </div>
            <p className="mt-4 text-xs leading-relaxed text-chalk-500">
              Costs about 0.006 SOL in rent. Nothing trades yet: this only writes the rules down. They cannot be edited afterwards, only replaced before the launch.
            </p>
          </>
        )}
      </Card>

      {/* ------------------------------- 2. the launch ------------------------------ */}
      <Card step={2} title="Launch the coin" done={!!curve}>
        {curve && saved.curve ? (
          <>
            <AddressRow label="Token address (mint)" address={curve.mint} />
            <AddressRow label="Curve address" address={saved.curve} />
            {pool && <AddressRow label="Pool address" address={pool.address} />}
            {position && <AddressRow label="Position address" address={position} />}
            <ul className="mt-3 space-y-1.5">
              {token && (
                <>
                  <Fact ok>
                    Supply {tokens(token.supply)}. Your wallet holds {tokens(token.balance)}.
                  </Fact>
                  <Fact ok={!token.canMint}>{token.canMint ? 'More can still be minted.' : 'Nobody can mint more: the supply is fixed.'}</Fact>
                  <Fact ok={!token.canFreeze}>{token.canFreeze ? 'Somebody can freeze holders’ accounts.' : 'Nobody can freeze a holder’s account.'}</Fact>
                </>
              )}
              {wrongWallet && <Fact ok={false}>This coin’s fees belong to another wallet ({settings?.feeClaimer}), not the one connected.</Fact>}
              {curve.graduated ? (
                <>
                  <Fact ok={!!pool && !pool.problem}>
                    {pool ? (pool.problem ?? `Graduated. It trades in its own Meteora pool, with a ${FEE_BPS / 100}% fee taken in SOL.`) : 'Graduated, and its pool is not where it was expected.'}
                  </Fact>
                  <Fact ok={!!position}>{position ? 'Your wallet holds the locked position, so it may claim the fees.' : 'No position of this wallet was found in the pool.'}</Fact>
                </>
              ) : complete ? (
                <Fact ok>The curve is complete and trading on it has stopped. Meteora moves it to its pool, normally within a minute or two.</Fact>
              ) : (
                <Fact ok>
                  On the curve: {sol4(curve.reserveLamports)} of {settings ? sol4(settings.thresholdLamports) : '…'} SOL bought{progress !== null ? ` (${progress.toFixed(1)}%)` : ''}.
                </Fact>
              )}
              <Fact ok>
                Fees waiting on the curve: {formatUnits(curve.feeLamports, LAMPORTS)} SOL. The keeper claims them once it has the token (step 3).
              </Fact>
            </ul>
            {complete && !curve.graduated && (
              <div className="mt-4 flex flex-wrap items-center gap-4">
                <Button loading={busy === 'graduate'} disabled={busy !== null} onClick={() => void graduate()}>
                  Graduate it now
                </Button>
                {busy === 'graduate' && note && <span className="text-sm text-chalk-400">{note}</span>}
                <span className="text-xs text-chalk-500">Only needed if it has been waiting for more than a few minutes. Costs about 0.03 SOL in rent.</span>
              </div>
            )}
            {error?.at === 'graduate' && <p className="mt-4 text-sm leading-relaxed text-down">{error.text}</p>}
            <div className="mt-4 flex flex-wrap items-center gap-4 text-xs">
              {saved.launchSig && (
                <a className="text-chalk-400 hover:text-chalk-100" href={explorerTx(saved.launchSig)} target="_blank" rel="noreferrer">
                  See the transaction
                </a>
              )}
              {busy === null && (
                <button type="button" className="text-chalk-500 hover:text-chalk-200" onClick={() => save({})}>
                  Forget this coin on this page
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name" value={name} onChange={setName} disabled={busy !== null} />
              <Field label="Symbol" value={symbol} onChange={setSymbol} disabled={busy !== null} mono />
            </div>
            <div className="mt-4">
              <Field
                label="Description link"
                value={uri}
                onChange={setUri}
                disabled={busy !== null}
                mono
                hint="Wallets read the token’s name and picture from this address. It can never be changed, so it must keep working: the default is served by this site, and the site’s domain must be live."
              />
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label="Your first buy (optional)"
                value={firstBuy}
                onChange={setFirstBuy}
                disabled={!settings || busy !== null}
                mono
                unit="SOL"
                placeholder="0"
                hint="Bought in the launch transaction itself, before anybody else can trade, at the 3% fee."
              />
              <div className="rounded-lg bg-deep-900 p-4">
                <div className="eyebrow">That buys about</div>
                <div className="num mt-1 text-chalk-100">{buyGets > 0n ? `${tokens(buyGets)} ${symbol.trim() || BRAND.ticker}` : '–'}</div>
                <div className="num mt-0.5 text-xs text-chalk-500">{buyGets > 0n ? `${((Number(buyGets) / Number(SUPPLY_RAW)) * 100).toFixed(2)}% of the supply` : ' '}</div>
              </div>
            </div>

            <label className="mt-5 flex items-start gap-3 text-sm text-chalk-300">
              <input type="checkbox" className="mt-1 h-4 w-4 accent-[var(--color-signal)]" checked={checked} onChange={(e) => setChecked(e.target.checked)} disabled={busy !== null} />
              <span>I have checked the name, the symbol, the link and the first buy. A launch cannot be undone, and anybody can trade the moment it lands.</span>
            </label>

            {unseen && (
              <p className="mt-4 text-sm leading-relaxed text-warn">
                A launch was started from this browser and the chain does not show it. If you approved it a moment ago, wait a minute before trying again, or you may launch two.
              </p>
            )}
            {(error?.at === 'launch' || (settings && launchProblem && (firstBuy.trim() !== '' || checked))) && (
              <p className="mt-4 text-sm leading-relaxed text-down">{error?.at === 'launch' ? error.text : launchProblem}</p>
            )}
            <div className="mt-5 flex flex-wrap items-center gap-4">
              <Button variant="primary" size="lg" loading={busy === 'launch'} disabled={!!launchProblem || busy !== null} onClick={() => void launch()}>
                Launch
              </Button>
              {busy === 'launch' && note && <span className="text-sm text-chalk-400">{note}</span>}
              {busy === null && (
                <button type="button" className="text-xs text-chalk-500 hover:text-chalk-200" onClick={() => setShowExisting((v) => !v)}>
                  I already launched it
                </button>
              )}
            </div>
            {showExisting && busy === null && (
              <div className="mt-4 flex flex-wrap items-end gap-3">
                <div className="min-w-0 flex-1">
                  <Field label="Curve address" value={existing} onChange={setExisting} mono placeholder="The curve's address, not the token's" />
                </div>
                <Button onClick={useExisting}>Use this coin</Button>
              </div>
            )}
            <p className="mt-4 text-xs leading-relaxed text-chalk-500">
              On top of the first buy, the token’s and the curve’s accounts cost about 0.02 SOL in rent and fees. The exact figure is shown by your wallet.
            </p>
          </>
        )}
      </Card>

      {/* ------------------------------ 3. the keeper ------------------------------ */}
      <KeeperHandover mint={curve?.mint ?? null} curve={curve && saved.curve ? saved.curve : null} lines={lines} />
    </>
  );
}

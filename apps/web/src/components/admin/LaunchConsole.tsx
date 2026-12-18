'use client';

import { AccountLayout, MINT_SIZE, MintLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { useConnection, useWallet as useSolanaWallet } from '@solana/wallet-adapter-react';
import { Keypair, PublicKey } from '@solana/web3.js';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { BRAND, COIN_LIMITS, coinDefaults, coinMessage, coinProblem, launchMessage, sameCoin, tidyCoin, type CoinDetails } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Pill } from '@/components/ui/primitives';
import { IS_TESTNET, KEEPER_URL, NETWORK, SITE_URL, explorerAddress, explorerTx } from '@/lib/env';
import { cx, fmtUsd } from '@/lib/format';
import { getCoin, getLaunch, sendCoin, sendLaunch } from '@/lib/keeper';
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
import { cannotLandAnyMore, follow, look, prepare } from '@/lib/launch/send';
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
  /**
   * The last block height the launch transaction can land at. Set only for a launch started here, never
   * for an address that was pasted in. Past it, a launch the chain does not show is known to be dead.
   */
  launchLastValid?: number;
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
  // Our own sentences about a simulation carry figures from the chain's log. They are not RPC status codes.
  if (/^(Nothing was sent|The simulation failed|The transaction)/.test(msg)) return msg.slice(0, 400);
  if (/\b(403|429)\b|Failed to fetch|NetworkError/i.test(msg)) {
    return 'The Solana RPC did not answer: it refused the request, or it is limiting how many this browser may make. Wait a moment and try again. If it keeps happening, the site needs an RPC of its own in NEXT_PUBLIC_SOLANA_RPC (the public one refuses browsers).';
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
/** What the wallet should hold before it creates the settings (about 0.006 SOL of rent, and fees). */
const SETTINGS_SPARE = 10_000_000n;
/** And before it graduates the coin by hand (about 0.03 SOL of rent, and fees). */
const GRADUATE_SPARE = 40_000_000n;
/** How long a save may wait for the keeper before the page stops waiting and says so. */
const COIN_WAIT_MS = 30_000;
/** The keeper asks the chain about a launch for two minutes. A little longer than that, and it is not answering. */
const HANDOVER_WAIT_MS = 180_000;

/* ------------------------------ the coin's description and links ------------------------------ */

/** The description link this site serves. Only what it answers can be set from here. */
const OUR_LINK = `${SITE_URL}/token.json`;
/** Details as the link shows them: an empty website means the site itself. */
const shown = (d: CoinDetails): CoinDetails => ({ ...d, website: d.website || SITE_URL });

/** What a description link answers, read the way a wallet reads it. Null when it is not a description. */
async function readLink(uri: string): Promise<CoinDetails | null> {
  const res = await fetch(uri, { cache: 'no-store' });
  if (!res.ok) throw new Error(`The link answered ${res.status}.`);
  const j = (await res.json()) as Record<string, unknown> | null;
  const s = (v: unknown): string => (typeof v === 'string' ? v : '');
  if (!j || !s(j.description)) return null;
  return tidyCoin({ description: j.description, website: s(j.website) || s(j.external_url), x: j.twitter, telegram: j.telegram });
}

/**
 * The coin's description, website and links.
 *
 * The token carries only a link, for good. What the link answers is typed
 * here: the wallet signs the text (no transaction), the keeper keeps it on
 * that signature, and the site's token.json answers with it. The launch waits
 * until the link itself shows what is typed, because wallets and explorers
 * read it the moment the coin exists and may not read it again for a while.
 */
function CoinDetailsForm({ uri, disabled, onBlock }: { uri: string; disabled: boolean; onBlock?: (why: string | null) => void }) {
  const { signMessage } = useSolanaWallet();
  const ours = uri.trim() === OUR_LINK;
  // Null until something is typed: the form then shows what the link shows.
  const [fields, setFields] = useState<CoinDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once a save is with the keeper.
  const [sent, setSent] = useState<{ at: number; refusedBefore: number; details: CoinDetails } | null>(null);
  const coin = useQuery({
    queryKey: ['keeper', 'coin'],
    queryFn: getCoin,
    enabled: ours,
    retry: false,
    refetchInterval: (q) => (sent && (q.state.data?.savedAt ?? 0) < sent.at ? 1_500 : 15_000),
  });
  const link = useQuery({
    queryKey: ['launch', 'link', OUR_LINK],
    queryFn: () => readLink(OUR_LINK),
    enabled: ours,
    retry: false,
    refetchInterval: (q) => (sent && !(q.state.data && sameCoin(shown(q.state.data), shown(sent.details))) ? 2_000 : 30_000),
  });

  const served = link.data ?? null;
  const value = fields ?? served ?? coinDefaults(SITE_URL);
  const tidy = tidyCoin(value);
  const problem = coinProblem(tidy);
  const dirty = served !== null ? !sameCoin(shown(tidy), shown(served)) : fields !== null;
  const kept = sent !== null && (coin.data?.savedAt ?? 0) >= sent.at;
  const refusal = sent !== null && !kept && coin.data?.refused && coin.data.refused.at > sent.refusedBefore ? coin.data.refused.reason : null;
  const waiting = sent !== null && !refusal && dirty;
  // The keeper holds one description and the link shows another: the site could not reach the keeper's API, and answered with its built-in words.
  const behind = !dirty && served !== null && !!coin.data?.details && !sameCoin(shown(coin.data.details), shown(served));
  const cannot = coin.isError ? `The keeper\u2019s API did not answer at ${KEEPER_URL}.` : coin.data && !coin.data.canSave ? coin.data.cannotSave : null;

  let block: string | null = null;
  if (ours) {
    if (dirty) block = 'Save the description and links first, or put them back: the description link still shows the old ones.';
    else if (!IS_TESTNET && link.isPending) block = 'The description link is still being read.';
    else if (!IS_TESTNET && served === null) block = 'The description link did not answer with a description. It has to work before the launch: wallets read it right away.';
    else if (behind) block = 'The description link is not showing the saved description yet. Wait a few seconds. If it stays, the site cannot reach the keeper\u2019s API.';
  }
  useEffect(() => {
    onBlock?.(block);
  }, [onBlock, block]);
  // A save the keeper never answers must not lock the form for good.
  useEffect(() => {
    if (!waiting) return;
    const t = window.setTimeout(() => {
      setSent(null);
      setError('The keeper has not answered. Check that it is running, then save again.');
    }, COIN_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [waiting]);

  if (!ours) {
    return (
      <p className="mt-4 text-xs leading-relaxed text-chalk-500">
        The description link below is not this site&rsquo;s, so the description, the website and the X link are whatever that address answers. They cannot be set here.
      </p>
    );
  }

  const set = (key: keyof CoinDetails) => (v: string): void => {
    setFields({ ...value, [key]: v });
    setSent(null);
    setError(null);
  };

  const save = async (): Promise<void> => {
    setError(null);
    if (problem) return;
    if (!signMessage) {
      setError('This wallet cannot sign a message, so it cannot save a description.');
      return;
    }
    setBusy(true);
    try {
      const at = Date.now();
      const signature = await signMessage(new TextEncoder().encode(coinMessage(NETWORK, tidy, at)));
      let text = '';
      for (const b of signature) text += String.fromCharCode(b);
      const refusedBefore = coin.data?.refused?.at ?? 0;
      await sendCoin({ details: tidy, at, signature: window.btoa(text) });
      setFields(tidy);
      setSent({ at, refusedBefore, details: tidy });
      void coin.refetch();
    } catch (e) {
      setError(refused(e) ? 'You turned the request down in your wallet. Nothing was saved.' : /Failed to fetch|NetworkError/i.test(String(e)) ? `The keeper\u2019s API did not answer at ${KEEPER_URL}.` : explain(e));
    } finally {
      setBusy(false);
    }
  };

  const locked = disabled || busy || waiting;
  return (
    <div className="mt-4">
      <label className="block">
        <span className="eyebrow">Description</span>
        <textarea
          rows={3}
          spellCheck
          value={value.description}
          disabled={locked}
          onChange={(e) => set('description')(e.target.value)}
          className="mt-1.5 block w-full resize-y rounded-sm border border-deep-600 bg-deep-900 px-3 py-2.5 text-[15px] leading-relaxed text-chalk-100 transition-colors placeholder:text-chalk-500 focus:border-signal focus:outline-none disabled:text-chalk-500"
        />
        <span className="mt-1.5 block text-xs leading-relaxed text-chalk-500">
          Shown by wallets and explorers next to the coin. {tidy.description.length} of {COIN_LIMITS.description} characters.
        </span>
      </label>
      <div className="mt-4 grid gap-4 sm:grid-cols-3">
        <Field label="Website" value={value.website} onChange={set('website')} disabled={locked} mono placeholder={SITE_URL} />
        <Field label="X link" value={value.x} onChange={set('x')} disabled={locked} mono placeholder="https://x.com/yourcoin" />
        <Field label="Telegram (optional)" value={value.telegram} onChange={set('telegram')} disabled={locked} mono placeholder="https://t.me/yourgroup" />
      </div>

      {fields !== null && problem ? (
        <p className="mt-3 text-sm text-down">{problem}</p>
      ) : error ? (
        <p className="mt-3 text-sm text-down">{error}</p>
      ) : refusal ? (
        <p className="mt-3 text-sm text-down">The keeper did not keep it. {refusal}</p>
      ) : waiting ? (
        <p className="mt-3 text-sm text-chalk-400">Saving. The description link shows it in a few seconds.</p>
      ) : dirty && cannot ? (
        <p className="mt-3 text-sm text-warn">The keeper will not take a description yet. {cannot}</p>
      ) : dirty ? (
        <p className="mt-3 text-sm text-warn">Not saved yet. The description link still shows the old description and links.</p>
      ) : behind ? (
        <p className="mt-3 text-sm text-warn">The description link is not showing the saved description yet. If this stays, the site cannot reach the keeper&rsquo;s API.</p>
      ) : served ? (
        <p className="mt-3 text-sm text-up">✓ The description link shows exactly this.</p>
      ) : link.isError ? (
        <p className="mt-3 text-sm text-warn">The description link did not answer, so what it shows could not be checked.</p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-4">
        <Button loading={busy || waiting} disabled={locked || !dirty || !!problem || !!cannot} onClick={() => void save()}>
          Save description and links
        </Button>
        {dirty && !busy && !waiting && (
          <button
            type="button"
            className="text-xs text-chalk-500 hover:text-chalk-200"
            onClick={() => {
              setFields(null);
              setSent(null);
              setError(null);
            }}
          >
            Put back what the link shows
          </button>
        )}
        <span className="text-xs text-chalk-500">Saving is a message your wallet signs. It is not a transaction and costs nothing.</span>
      </div>
    </div>
  );
}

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
  useEffect(() => {
    if (!checking) return;
    const t = window.setTimeout(() => {
      setSentAfter(null);
      setError('The keeper has not answered in three minutes. Check that it is running, then press again.');
    }, HANDOVER_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [checking]);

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
        <>
          <p className="text-sm leading-relaxed text-chalk-500">Once the coin is launched, one press here tells the keeper which token it is. Nothing to paste into Dokploy.</p>
          {/* Said before the launch, while it can still be put right in peace. */}
          {status.isError ? (
            <p className="mt-3 text-sm text-warn">
              The keeper&rsquo;s API did not answer at {KEEPER_URL}. The launch itself does not need it, but the keeper has to be running before it can take the token.
            </p>
          ) : has ? (
            <p className="mt-3 text-sm text-warn">The keeper already has a token ({s?.tokenAddress}). It will not take another one from this page.</p>
          ) : s && !s.listening ? (
            <p className="mt-3 text-sm text-warn">The keeper will not take a launch yet. {s.notListening}</p>
          ) : s ? (
            <p className="mt-3 text-sm text-up">✓ The keeper is running and ready to take the token.</p>
          ) : null}
        </>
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
  // Why the description is not ready for a launch yet, from its form. Null when it is.
  const [coinBlock, setCoinBlock] = useState<string | null>(null);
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

  // A curve this browser started, or was given, that the chain does not show (yet).
  const unseen = !!saved.curve && !!c && !curve && busy !== 'launch';
  // Started here, as opposed to an address that was pasted in.
  const startedHere = saved.launchLastValid !== undefined;
  /*
   * Is that launch still on its way? Until this says it is dead, nothing else may be sent: a second
   * launch would be a second coin. It is dead when its transaction failed, or when the chain is past
   * the last height it could land at and the curve is still not there.
   */
  const pending = useQuery({
    queryKey: ['launch', 'pending', NETWORK, saved.curve ?? '', saved.launchSig ?? '', saved.launchLastValid ?? 0],
    enabled: unseen && startedHere,
    refetchInterval: 4_000,
    retry: false,
    queryFn: async (): Promise<'waiting' | 'dead'> => {
      if (!saved.curve || saved.launchLastValid === undefined) return 'waiting';
      if (saved.launchSig) {
        const out = await look(connection, saved.launchSig, saved.launchLastValid);
        if (out === 'landed' || out === 'waiting') return 'waiting';
        if (out === 'failed') return 'dead';
      } else if (!(await cannotLandAnyMore(connection, saved.launchLastValid))) return 'waiting';
      // Past its time. One last look at the curve itself, so a launch that landed in its last block is not called dead.
      return (await readCurve(connection, new PublicKey(saved.curve))) ? 'waiting' : 'dead';
    },
  });
  const launchDead = unseen && startedHere && pending.data === 'dead';
  const launchOnItsWay = unseen && startedHere && !launchDead;

  /** Sends one prepared transaction and follows it. `remember` is written down before it leaves, `forget` restores what was there. */
  const run = async (at: Busy, what: string, build: () => Promise<{ send: () => Promise<{ sig: string; lastValid: number }>; onSent: (sig: string) => void; forget: () => void }>) => {
    setBusy(at);
    setError(null);
    setNote('Building and simulating the transaction…');
    let asked = false;
    let sent = false;
    let forget: (() => void) | null = null;
    try {
      const b = await build();
      forget = b.forget;
      setNote('Approve it in your wallet, within about a minute.');
      asked = true;
      const { sig, lastValid } = await b.send();
      sent = true;
      b.onSent(sig);
      setNote('Sent. Waiting for the chain to confirm it…');
      const out = await follow(connection, sig, lastValid);
      // Both are final: it is certain nothing came of it, so the address is forgotten and the way is clear again.
      if (out !== 'landed') b.forget();
      if (out === 'failed') throw new Error(`The transaction failed on chain. ${what} Only the network fee was spent.`);
      if (out === 'expired') throw new Error(`The transaction did not land in time and never will. ${what} Try again.`);
    } catch (e) {
      // Stopped before the wallet was asked, or turned down in the wallet: nothing is on its way, so the address is forgotten.
      // After any other failure it may still land, so it is kept and the chain is watched for it. Once the wallet has
      // sent it, no error is taken for a "no": a dropped connection can read like one, while the transaction lands.
      if (forget && !sent && (!asked || refused(e))) forget();
      setError({ at, text: explain(e) });
    } finally {
      // The chain is read again BEFORE the buttons come back, so a launch that just landed is on the page by then.
      await refetch().catch(() => undefined);
      setBusy(null);
      setNote(null);
    }
  };

  /* ---- step 1: the curve's settings ---- */
  // A typed price is read strictly: "182,50" is not 18,250. Only digits, with a dot before the cents.
  const priceRaw = priceText.trim().replace(/^\$\s*/, '');
  const typedPrice = priceRaw === '' ? null : /^\d+(\.\d+)?$/.test(priceRaw) ? Number(priceRaw) : NaN;
  const price = typedPrice ?? solUsd;
  // How far a typed price is from the live one. A slip of the finger here would move both market caps for good.
  const priceOff = typedPrice !== null && Number.isFinite(typedPrice) && solUsd ? Math.abs(typedPrice / solUsd - 1) : 0;
  const priceProblem =
    price === null
      ? 'Waiting for the SOL price…'
      : !Number.isFinite(price) || price <= 0
        ? 'The SOL price must be a plain number, with a dot before the cents: 182.50'
        : priceOff > 0.1
          ? `That is ${Math.round(priceOff * 100)}% away from the live SOL price of ${fmtUsd(solUsd)}, so the coin would not start at $${START_CAP_USD.toLocaleString('en-US')}. Leave the field empty to use the live price.`
          : null;
  const settingsProblem = !c
    ? 'The chain is still being read.'
    : launchOnItsWay
      ? 'A launch from this browser is still on its way. Wait until the chain shows it, or until it can no longer land.'
      : c.sol < SETTINGS_SPARE
        ? `Your wallet holds ${sol4(c.sol)} SOL. Creating the settings needs about 0.01 SOL.`
        : null;
  const plan = useMemo(() => {
    if (price === null || !Number.isFinite(price) || price <= 0) return null;
    try {
      return { startSol: START_CAP_USD / price, endSol: GRADUATION_CAP_USD / price, buysLamports: graduationLamports(price) };
    } catch {
      return null;
    }
  }, [price]);
  // How far the live SOL price has carried the starting market cap from the one the settings were made for.
  const startUsdNow = settings && solUsd ? settings.startCapSol * solUsd : null;
  const drifted = startUsdNow !== null && Math.abs(startUsdNow / START_CAP_USD - 1) > 0.1;

  const createSettings = (): Promise<void> =>
    run('settings', 'No settings were created.', async () => {
      if (price === null || priceProblem) throw new Error(priceProblem ?? 'The SOL price is missing.');
      if (settingsProblem) throw new Error(settingsProblem);
      const owner = new PublicKey(address);
      const key = Keypair.generate();
      const prepared = await prepare(connection, owner, await createSettingsInstructions(connection, { wallet: owner, config: key.publicKey, solUsd: price }));
      // The new account's own key signs once, to claim its address. After that it has no power over anything.
      prepared.tx.sign([key]);
      // Written down before it is sent, so a reload cannot lose track of it.
      const before = saved;
      save({ config: key.publicKey.toBase58() });
      return {
        send: async () => ({ sig: await sendTransaction(prepared.tx, connection, { preflightCommitment: 'confirmed', maxRetries: 5 }), lastValid: prepared.lastValidBlockHeight }),
        onSent: (sig) => save({ config: key.publicKey.toBase58(), configSig: sig }),
        forget: () => save(before),
      };
    });

  /* ---- step 2: the launch ---- */
  const buyLamports = firstBuy.trim() === '' ? 0n : parseUnits(firstBuy, LAMPORTS);
  const buyGets = settings && buyLamports !== null && buyLamports > 0n ? firstBuyTokens(settings, buyLamports) : 0n;
  let launchProblem: string | null = null;
  if (!c) launchProblem = 'The chain is still being read.';
  else if (launchOnItsWay) launchProblem = 'A launch from this browser is still on its way. Wait until the chain shows it, or until it can no longer land.';
  else if (!settings) launchProblem = 'Create the settings first.';
  else if (settings.problem) launchProblem = settings.problem;
  else if (drifted) {
    launchProblem = `SOL has moved since these settings were made: the coin would start at about ${fmtUsd(startUsdNow, { decimals: 0 })}, not $${START_CAP_USD.toLocaleString('en-US')}. Make new settings in step 1 first.`;
  } else if (!name.trim() || bytes(name.trim()) > NAME_MAX) launchProblem = `The name must be 1 to ${NAME_MAX} characters.`;
  else if (!symbol.trim() || bytes(symbol.trim()) > SYMBOL_MAX) launchProblem = `The symbol must be 1 to ${SYMBOL_MAX} characters.`;
  else if (!/^https:\/\/\S+$/.test(uri.trim()) || bytes(uri.trim()) > URI_MAX) launchProblem = `The description link must be an https address of at most ${URI_MAX} characters.`;
  else if (coinBlock) launchProblem = coinBlock;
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
      // What was there before, without a launch that is known to be dead.
      const before: Saved = { config: saved.config, configSig: saved.configSig };
      const next: Saved = { ...before, config: configKey, mint: mintKey.publicKey.toBase58(), curve: curveKey.toBase58(), launchLastValid: prepared.lastValidBlockHeight };
      save(next);
      return {
        send: async () => ({ sig: await sendTransaction(prepared.tx, connection, { preflightCommitment: 'confirmed', maxRetries: 5 }), lastValid: prepared.lastValidBlockHeight }),
        onSent: (sig) => {
          save({ ...next, launchSig: sig });
          // The tick was for that launch. Another one needs another look.
          setChecked(false);
        },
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
    // The settings stay: if this address turns out to be wrong, they need not be paid for again.
    save({ config: saved.config, configSig: saved.configSig, curve: v });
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

  const graduateProblem = c && c.sol < GRADUATE_SPARE ? `Your wallet holds ${sol4(c.sol)} SOL. Graduating by hand needs about 0.04 SOL.` : null;
  const lines = curve && saved.curve ? `TOKEN_ADDRESS=${curve.mint}\nCURVE_ADDRESS=${saved.curve}\nCOLLECTOR_ADDRESS=${address}` : null;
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
                  {drifted && !curve && ` SOL has moved since these settings were made: make new ones to start at $${START_CAP_USD.toLocaleString('en-US')} again.`}
                </Fact>
              )}
            </ul>
            <div className="mt-4 flex flex-wrap items-center gap-4 text-xs">
              {saved.configSig && (
                <a className="text-chalk-400 hover:text-chalk-100" href={explorerTx(saved.configSig)} target="_blank" rel="noreferrer">
                  See the transaction
                </a>
              )}
              {!curve && busy === null && !launchOnItsWay && (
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
            {(error?.at === 'settings' || (priceProblem && priceText.trim() !== '') || (c && settingsProblem)) && (
              <p className="mt-4 text-sm leading-relaxed text-down">
                {error?.at === 'settings' ? error.text : priceProblem && priceText.trim() !== '' ? priceProblem : settingsProblem}
              </p>
            )}
            <div className="mt-5 flex flex-wrap items-center gap-4">
              <Button variant="primary" size="lg" loading={busy === 'settings'} disabled={!!priceProblem || !!settingsProblem || busy !== null} onClick={() => void createSettings()}>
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
                <Button loading={busy === 'graduate'} disabled={busy !== null || !!graduateProblem} onClick={() => void graduate()}>
                  Graduate it now
                </Button>
                {busy === 'graduate' && note && <span className="text-sm text-chalk-400">{note}</span>}
                <span className="text-xs text-chalk-500">Only needed if it has been waiting for more than a few minutes. Costs about 0.03 SOL in rent.</span>
              </div>
            )}
            {error?.at === 'graduate' ? (
              <p className="mt-4 text-sm leading-relaxed text-down">{error.text}</p>
            ) : complete && !curve.graduated && graduateProblem ? (
              <p className="mt-4 text-sm leading-relaxed text-down">{graduateProblem}</p>
            ) : null}
            <details className="mt-4">
              <summary className="cursor-pointer text-xs text-chalk-500 hover:text-chalk-200">Change the description, the website or the X link</summary>
              <CoinDetailsForm uri={OUR_LINK} disabled={busy !== null} />
              <p className="mt-3 text-xs leading-relaxed text-chalk-500">
                This changes what {OUR_LINK} answers. A wallet or explorer that has already read it may show the old text for a while.
              </p>
            </details>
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
            <CoinDetailsForm uri={uri} disabled={busy !== null} onBlock={setCoinBlock} />
            <details className="mt-4">
              <summary className="cursor-pointer text-xs text-chalk-500 hover:text-chalk-200">The description link written into the token</summary>
              <div className="mt-3">
                <Field
                  label="Description link"
                  value={uri}
                  onChange={setUri}
                  disabled={busy !== null}
                  mono
                  hint="The token carries this address for good, and wallets read the description, the picture and the links from it. The default is served by this site with what you save above, so the site’s domain must stay live. Change it only if you host the description somewhere else."
                />
              </div>
            </details>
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
              <span>I have checked the name, the symbol, the description, the links and the first buy. A launch cannot be undone, and anybody can trade the moment it lands.</span>
            </label>

            {launchOnItsWay ? (
              <p className="mt-4 text-sm leading-relaxed text-warn">
                A launch was started from this browser and the chain does not show it yet. Launching is held until it lands or can no longer land, which takes two minutes at
                most, so that two coins are never launched.
              </p>
            ) : launchDead ? (
              <p className="mt-4 text-sm leading-relaxed text-warn">
                The launch started from this browser did not land, and it no longer can. No coin was launched. Launching again is safe.
              </p>
            ) : unseen ? (
              <p className="mt-4 text-sm leading-relaxed text-warn">The chain shows no curve at that address. Check that it is the curve&rsquo;s address, not the token&rsquo;s.</p>
            ) : null}
            {(error?.at === 'launch' || (settings && launchProblem && !launchOnItsWay && (firstBuy.trim() !== '' || checked))) && (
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

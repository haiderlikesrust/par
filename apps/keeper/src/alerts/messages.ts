import {
  ALERT_THRESHOLD_MAX_PCT,
  ALERT_THRESHOLD_MIN_PCT,
  BRAND,
  coinOf,
  fromMicro,
} from '@app/shared';
import type { EventRow, PositionRow } from '../db';
import { isAddress } from '../util';
import { MAX_PER_CHAT, type SubRow } from './store';

/**
 * What people type to the bot, and what the bot says. Nothing here talks to
 * Telegram or to a database: text in, text out.
 *
 * The messages are in Telegram's HTML. Every value that did not come from this
 * file goes through `esc`. They say what happened in plain words, promise
 * nothing ("best effort"), and name the product and the site, not the exchange.
 */

/* -------------------------------- commands -------------------------------- */

export type Command =
  | { kind: 'hello' }
  | { kind: 'watch'; address: string }
  | { kind: 'bad-address'; typed: string }
  | { kind: 'stop'; address: string | null }
  | { kind: 'status' }
  | { kind: 'threshold'; pct: number | null }
  | { kind: 'help' };

/** As a plain yes or no: the guard itself would tell the compiler that text which is no address is no text at all. */
const isAddr = (s: string): boolean => isAddress(s);

/**
 * Reads one message. Null means it was a command for another bot in the same
 * chat, and deserves no answer. A wallet address on its own is taken as "watch
 * this", because that is what somebody pasting one means.
 */
export function parseCommand(text: string, bot: string | null): Command | null {
  const t = text.trim();
  if (isAddr(t)) return { kind: 'watch', address: t };
  if (!t.startsWith('/')) return { kind: 'help' };

  const [head = '', ...rest] = t.split(/\s+/);
  const [name = '', to] = head.slice(1).split('@');
  if (to !== undefined && bot !== null && to.toLowerCase() !== bot.toLowerCase()) return null;
  const arg = rest.join(' ').trim();

  switch (name.toLowerCase()) {
    case 'start':
      // The site's link arrives as "/start <address>". Opened with no address it is only a greeting.
      if (arg === '') return { kind: 'hello' };
      return isAddr(arg) ? { kind: 'watch', address: arg } : { kind: 'bad-address', typed: arg };
    case 'watch':
      return isAddr(arg) ? { kind: 'watch', address: arg } : { kind: 'bad-address', typed: arg };
    case 'stop':
    case 'unwatch':
      if (arg === '') return { kind: 'stop', address: null };
      return isAddr(arg) ? { kind: 'stop', address: arg } : { kind: 'bad-address', typed: arg };
    case 'status':
    case 'list':
      return { kind: 'status' };
    case 'threshold': {
      const n = Number(arg.replace(/%$/, '').replace(',', '.'));
      const ok = arg !== '' && Number.isFinite(n) && n >= ALERT_THRESHOLD_MIN_PCT && n <= ALERT_THRESHOLD_MAX_PCT;
      return { kind: 'threshold', pct: ok ? Math.round(n * 10) / 10 : null };
    }
    default:
      return { kind: 'help' };
  }
}

/** What Telegram lists when someone types "/". */
export const BOT_COMMANDS = [
  { command: 'watch', description: 'Watch a wallet: /watch <address>' },
  { command: 'status', description: 'The wallets you watch, and how close they are' },
  { command: 'threshold', description: 'How close counts as close: /threshold 5' },
  { command: 'stop', description: 'Stop every alert, or /stop <address> for one' },
  { command: 'help', description: 'What this bot does' },
];

/* --------------------------------- pieces --------------------------------- */

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const short = (a: string): string => (a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

const usd = (micro: number | null | undefined): string =>
  `$${fromMicro(micro ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const px = (n: number): string => {
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : 6;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
};

const pct = (n: number): string => `${(Math.round(n * 10) / 10).toLocaleString('en-US', { maximumFractionDigits: 1 })}%`;

const link = (href: string, label: string): string => `<a href="${esc(href)}">${esc(label)}</a>`;

export interface Places {
  /** The site, no trailing slash. */
  site: string;
  /** A transaction on a public Solana explorer. */
  tx: (sig: string) => string;
}

export function placesFor(network: 'mainnet' | 'testnet'): Places {
  const cluster = network === 'testnet' ? '?cluster=devnet' : '';
  return { site: BRAND.siteUrl, tx: (sig) => `https://solscan.io/tx/${sig}${cluster}` };
}

const walletLine = (address: string): string => `Wallet <code>${esc(short(address))}</code>`;
/** The wallet's own page on the site: its positions, its cover, what it has been paid. */
const walletPage = (p: Places, address: string): string => `${p.site}/me?address=${encodeURIComponent(address)}`;

/** Distance from the mark to the exchange's liquidation price, in percent of the mark. Null when it gave no such price. */
export function distancePct(p: Pick<PositionRow, 'mark_px' | 'liq_px'>): number | null {
  if (p.liq_px === null || !(p.mark_px > 0)) return null;
  return (Math.abs(p.mark_px - p.liq_px) / p.mark_px) * 100;
}

/* --------------------------------- replies -------------------------------- */

const WHAT = [
  '• a position comes close to its liquidation price',
  '• the pool sends a rescue',
  '• the wallet is liquidated',
  '• a refund is paid',
].join('\n');

export function helpText(p: Places): string {
  return [
    `<b>${esc(BRAND.name)} alerts</b>`,
    'Send a Solana wallet address and this chat gets a message when:',
    WHAT,
    '',
    '/watch &lt;address&gt; to watch a wallet',
    '/status to see what you watch',
    '/threshold 5 to choose how close counts as close, in percent',
    '/stop to end every alert',
    '',
    `Everything sent here is already public on ${link(p.site, BRAND.domain)}. Alerts are best effort: they can be late, and they are no reason to stop watching your own positions.`,
  ].join('\n');
}

export function watchingText(p: Places, address: string, threshold: number, already: boolean): string {
  return [
    `<b>${already ? 'Already watching' : 'Watching'} <code>${esc(short(address))}</code></b>`,
    'This chat gets a message when:',
    `• a position is within ${pct(threshold)} of its liquidation price`,
    '• the pool sends a rescue',
    '• the wallet is liquidated',
    '• a refund is paid',
    '',
    `Rescues and refunds are best effort, never a guarantee. ${link(walletPage(p, address), 'See this wallet’s cover')}.`,
    '/stop ends the alerts.',
  ].join('\n');
}

export function badAddressText(): string {
  return 'That is not a Solana wallet address. Send /watch followed by the address, exactly as your wallet shows it: capitals matter.';
}

export function fullText(kind: 'chat-full' | 'full'): string {
  return kind === 'chat-full'
    ? `This chat already watches ${MAX_PER_CHAT} wallets, which is the most one chat can. Send /stop followed by an address to free a place.`
    : 'The bot is watching as many wallets as it can for now. Try again later.';
}

export function stoppedText(n: number, address: string | null): string {
  if (n === 0) return address ? 'This chat was not watching that wallet.' : 'This chat was not watching any wallet.';
  return address ? `Stopped. No more alerts for <code>${esc(short(address))}</code>.` : 'Stopped. This chat gets no more alerts.';
}

export function thresholdText(pctOrNull: number | null, changed: number): string {
  if (pctOrNull === null) {
    return `Send /threshold followed by a number from ${ALERT_THRESHOLD_MIN_PCT} to ${ALERT_THRESHOLD_MAX_PCT}: the distance from the liquidation price, in percent, under which you want a message.`;
  }
  if (changed === 0) return 'This chat is not watching a wallet yet. Send a wallet address first.';
  return `Done. A position now counts as close within ${pct(pctOrNull)} of its liquidation price.`;
}

/** What `/status` lists for one watched wallet: its open positions as the keeper last saw them. */
export function statusText(p: Places, subs: SubRow[], positions: Map<string, PositionRow[]> | null): string {
  if (subs.length === 0) return 'This chat is not watching any wallet. Send a Solana wallet address to start.';
  const out: string[] = [];
  for (const s of subs) {
    out.push(`<b><code>${esc(short(s.address))}</code></b> · close means within ${pct(s.threshold)}`);
    const rows = positions?.get(s.address) ?? [];
    if (positions === null) out.push('The keeper’s figures are not available right now.');
    else if (rows.length === 0) out.push('No open position.');
    for (const r of rows) {
      const d = distancePct(r);
      out.push(
        `• ${esc(coinOf(r.symbol))} ${r.qty > 0 ? 'long' : 'short'}: ${d === null ? 'no liquidation price given' : `${pct(d)} from liquidation`}`,
      );
    }
    out.push(link(walletPage(p, s.address), 'Cover and history'));
    out.push('');
  }
  out.push('These are the keeper’s figures from its last look, not tick by tick.');
  return out.join('\n');
}

/* --------------------------------- alerts --------------------------------- */

export function dangerText(p: Places, address: string, r: PositionRow, distance: number): string {
  const coin = coinOf(r.symbol);
  const lines = [
    `<b>${esc(coin)} ${r.qty > 0 ? 'long' : 'short'} is ${pct(distance)} from liquidation</b>`,
    walletLine(address),
    `Mark ${px(r.mark_px)}${r.liq_px !== null ? ` · liquidation price ${px(r.liq_px)}` : ''} (the exchange’s own estimate, at the keeper’s last look).`,
    '',
    `You can add margin or reduce the position yourself: ${link(`${p.site}/trade/${encodeURIComponent(coin)}`, 'open the terminal')}.`,
    'If this wallet is covered, the pool tries a rescue near the line. Best effort, never a guarantee.',
  ];
  return lines.join('\n');
}

/** Why a liquidation did not join the refund queue, where a short honest sentence exists for the reason. */
const NOT_QUEUED: Record<string, string> = {
  NOT_HOLDER: 'the wallet held no tier at the time',
  HOLD_TOO_SHORT: 'cover had not started yet',
  SUSPENDED: 'cover was suspended at the time',
  UNCOVERED_MARKETS: 'that market is not covered',
  ISOLATED_ONLY: 'isolated positions are not refunded',
  TOO_SMALL: 'the loss counted was too small',
  ALREADY_TOPPED_UP: 'the rescues already sent cover this loss',
  NO_BUDGET: 'the wallet’s budget for the current window is used up',
};

export interface EventFacts {
  /** The transaction that carried the payment, when there is one. */
  sig: string | null;
  /** For a queued liquidation: what is owed, and its place in line (null while it is being passed over). */
  owed: number | null;
  place: number | null;
}

/**
 * The message for one row of the keeper's `events`, or null for a kind
 * nobody is alerted about (fees arriving, a pause).
 */
export function eventText(p: Places, e: EventRow, facts: EventFacts): string | null {
  const address = e.address;
  if (!address) return null;
  const coin = e.coin ? ` · ${esc(e.coin)}` : '';
  const rehearsal = e.note === 'dry-run: not sent';
  const txLink = facts.sig ? link(p.tx(facts.sig), 'Transaction') : null;
  const page = link(walletPage(p, address), 'Details');

  if (e.type === 'rescue') {
    if (rehearsal) {
      return [
        `<b>Rehearsal: a rescue of ${usd(e.amount)} would have been sent</b>`,
        `${walletLine(address)}${coin}`,
        'The keeper is running a dry run. No money moved.',
      ].join('\n');
    }
    return [
      `<b>Rescue sent: ${usd(e.amount)}</b>`,
      `${walletLine(address)}${coin}`,
      'The pool added margin to this wallet’s trading account. It counts once the exchange credits the deposit.',
      'Withdrawing, or raising the position’s leverage, soon after a rescue suspends cover.',
      [txLink, page].filter(Boolean).join(' · '),
    ].join('\n');
  }

  if (e.type === 'refund') {
    if (rehearsal) {
      return [
        `<b>Rehearsal: a refund of ${usd(e.amount)} would have been paid</b>`,
        `${walletLine(address)}${coin}`,
        'The keeper is running a dry run. No money moved.',
      ].join('\n');
    }
    return [
      `<b>Refund paid: ${usd(e.amount)}</b>`,
      `${walletLine(address)}${coin}`,
      e.note === 'paid in full'
        ? 'That entry is now paid in full.'
        : 'Part of what is owed. The rest keeps its place in line and is paid as fees arrive.',
      [txLink, link(`${p.site}/queue`, 'The queue')].filter(Boolean).join(' · '),
    ].join('\n');
  }

  if (e.type === 'liquidation') {
    const head = [`<b>Liquidated${e.coin ? `: ${esc(e.coin)}` : ''}</b>`, walletLine(address)];
    const loss = e.amount !== null && e.amount > 0 ? `Loss counted: ${usd(e.amount)}. ` : '';
    if (e.note?.startsWith('queued #')) {
      const owed = facts.owed !== null ? `${usd(facts.owed)} owed` : 'a refund owed';
      const place = facts.place !== null ? `, place ${facts.place} in line` : '';
      return [
        ...head,
        `${loss}It joined the refund queue: ${owed}${place}.`,
        'Refunds are paid as fees arrive. They are best effort, never a guarantee.',
        link(`${p.site}/queue`, 'The queue'),
      ].join('\n');
    }
    const why = e.note ? NOT_QUEUED[e.note] : undefined;
    return [...head, `${loss}It did not join the refund queue${why ? `: ${why}` : ''}.`, page].join('\n');
  }

  return null;
}

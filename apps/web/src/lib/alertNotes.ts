import { BRAND, dangerStep, type DangerLook, type WalletResponse } from '@app/shared';
import { fmtPct, fmtUsd } from './format';

/**
 * What the site itself notifies about, while it is open in a tab: the same
 * four things the Telegram bot sends, by the same rule for "close". Worked out
 * from the keeper's answer for one wallet and from what this browser has
 * already been told. Nothing here touches the browser: figures in, notes out.
 */

/** What this browser has already notified about, for one wallet. */
export interface Seen {
  v: 1;
  /** Positions currently flagged as close. */
  flagged: string[];
  /** Rescues already announced (or already there when the alerts were switched on). */
  rescues: number[];
  /** What each refund-queue entry had been paid when it was last looked at, by entry id. */
  paid: Record<string, number>;
}

export interface Note {
  /** Names the thing notified about. A second note with the same tag replaces the first instead of stacking. */
  tag: string;
  title: string;
  body: string;
}

/** A browser keeps at most this many rescue ids per wallet. The keeper lists the last twenty. */
const KEEP_RESCUES = 60;

const short = (a: string): string => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Checks what was read back from storage: anything of the wrong shape counts as never seen. */
export function asSeen(v: unknown): Seen | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Partial<Seen>;
  if (r.v !== 1 || !Array.isArray(r.flagged) || !Array.isArray(r.rescues) || typeof r.paid !== 'object' || r.paid === null) return null;
  const paid: Record<string, number> = {};
  for (const [k, n] of Object.entries(r.paid)) if (typeof n === 'number' && Number.isFinite(n)) paid[k] = n;
  return {
    v: 1,
    flagged: r.flagged.filter((x): x is string => typeof x === 'string'),
    rescues: r.rescues.filter((x): x is number => typeof x === 'number'),
    paid,
  };
}

/**
 * One look at a wallet. Returns what to notify now and what to remember.
 *
 * The first look at a wallet (`seen` is null) announces nothing that already
 * happened: the rescues and refunds on record are noted as known. A position
 * that is close at that moment is still news, as it is for the bot.
 */
export function notesFor(w: WalletResponse, seen: Seen | null, thresholdPct: number): { seen: Seen; notes: Note[] } {
  const first = seen === null;
  const was: Seen = seen ?? { v: 1, flagged: [], rescues: [], paid: {} };
  const notes: Note[] = [];
  // The demo's wallets are made up; a dry run moves no money and says so.
  const quiet = w.mode === 'demo';
  const rehearsal = w.mode === 'dry-run';
  const who = short(w.address);

  // Positions. An API that does not send them yet leaves the flags as they were.
  let flagged = was.flagged;
  if (Array.isArray(w.positions)) {
    const looks: DangerLook[] = w.positions.map((p) => ({ key: `${p.coin}:${p.margin}`, distancePct: p.distancePct }));
    const step = dangerStep(was.flagged, looks, thresholdPct);
    flagged = step.flagged;
    for (const look of step.fire) {
      const p = w.positions.find((x) => `${x.coin}:${x.margin}` === look.key);
      if (!p || look.distancePct === null) continue;
      notes.push({
        tag: `mayday:close:${w.address}:${look.key}`,
        title: `${p.coin} ${p.side} is ${fmtPct(look.distancePct, 1)} from liquidation`,
        body: `Wallet ${who}. You can add margin or reduce the position yourself. If the wallet is covered, the pool tries a rescue near the line: best effort, never a guarantee.`,
      });
    }
  }

  const known = new Set(was.rescues);
  const rescues = [...was.rescues];
  for (const r of w.rescues) {
    // A rescue that is decided but not sent yet is announced once it has gone out.
    if (r.status === 'pending' || known.has(r.id)) continue;
    rescues.push(r.id);
    if (first) continue;
    notes.push(
      r.status === 'would-send'
        ? {
            tag: `mayday:rescue:${r.id}`,
            title: `Rehearsal: a rescue of ${fmtUsd(r.amountUsd)} would have been sent`,
            body: `Wallet ${who}. The keeper is running a dry run. No money moved.`,
          }
        : {
            tag: `mayday:rescue:${r.id}`,
            title: `Rescue sent: ${fmtUsd(r.amountUsd)}`,
            body: `Wallet ${who}${r.coin ? `, ${r.coin}` : ''}. The pool added margin to the trading account. It counts once the exchange credits the deposit.`,
          },
    );
  }

  // Only the entries the keeper still lists are remembered: one that has dropped off its list cannot come back.
  const paid: Record<string, number> = {};
  for (const q of w.queue) {
    const id = String(q.id);
    const before = was.paid[id];
    paid[id] = q.paidUsd;
    if (first) continue;
    if (before === undefined) {
      notes.push({
        tag: `mayday:queue:${q.id}`,
        title: `Liquidated${q.coin ? `: ${q.coin}` : ''}`,
        body: `Wallet ${who}. It joined the refund queue: ${fmtUsd(Math.max(0, q.owedUsd - q.paidUsd))} owed${q.position != null ? `, place ${q.position} in line` : ''}. Refunds are paid as fees arrive, best effort.`,
      });
    } else if (q.paidUsd > before + 0.004) {
      const amount = fmtUsd(q.paidUsd - before);
      const full = q.status === 'paid' || q.paidUsd >= q.owedUsd;
      notes.push(
        rehearsal
          ? {
              tag: `mayday:refund:${q.id}:${q.paidUsd}`,
              title: `Rehearsal: a refund of ${amount} would have been paid`,
              body: `Wallet ${who}. The keeper is running a dry run. No money moved.`,
            }
          : {
              tag: `mayday:refund:${q.id}:${q.paidUsd}`,
              title: `Refund paid: ${amount}`,
              body: `Wallet ${who}. ${full ? 'That entry is now paid in full.' : 'Part of what is owed. The rest keeps its place in line.'}`,
            },
      );
    }
  }

  return {
    seen: { v: 1, flagged, rescues: rescues.slice(-KEEP_RESCUES), paid },
    notes: quiet ? [] : notes.map((n) => ({ ...n, title: `${BRAND.name}: ${n.title}` })),
  };
}

/** Whether two records of what was seen say the same thing, so storage is only written when something changed. */
export function sameSeen(a: Seen | null, b: Seen): boolean {
  return a !== null && JSON.stringify(a) === JSON.stringify(b);
}

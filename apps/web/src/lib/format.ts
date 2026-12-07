/** Display formatting. Order formatting for the exchange lives in @app/shared. */

const DASH = '—';

export function fmtUsd(n: number | null | undefined, opts: { decimals?: number; sign?: boolean } = {}): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  const decimals = opts.decimals ?? 2;
  const abs = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const lean = leanOf(n, decimals);
  const sign = lean < 0 ? '-' : opts.sign && lean > 0 ? '+' : '';
  return `${sign}$${abs}`;
}

/**
 * Which way a number leans once it is rounded for display. A loss too small
 * to show counts as flat, so the screen never says "-$0.00" in red.
 */
export function leanOf(n: number | null | undefined, decimals = 2): -1 | 0 | 1 {
  if (n == null || !Number.isFinite(n) || Number(Math.abs(n).toFixed(decimals)) === 0) return 0;
  return n > 0 ? 1 : -1;
}

/** The colour for a profit or a loss, by the same rounding. */
export function toneOf(n: number | null | undefined, decimals = 2, flat = ''): string {
  const lean = leanOf(n, decimals);
  return lean > 0 ? 'text-up' : lean < 0 ? 'text-down' : flat;
}

/** $1.2K, $3.4M, $5.6B. */
export function fmtUsdCompact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  if (abs >= 1e3) return `${sign}$${abs.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  return `${sign}$${abs.toFixed(2)}`;
}

export function fmtCompact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${abs.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/** Price with a sensible number of decimals for its magnitude. */
export function fmtPx(n: number | string | null | undefined, decimals?: number): string {
  const v = typeof n === 'string' ? Number(n) : n;
  if (v == null || !Number.isFinite(v)) return DASH;
  const d = decimals ?? pxDecimals(v);
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function pxDecimals(v: number): number {
  const a = Math.abs(v);
  if (a >= 10_000) return 0;
  if (a >= 1_000) return 1;
  if (a >= 100) return 2;
  if (a >= 1) return 3;
  if (a >= 0.01) return 5;
  return 7;
}

export function fmtSize(n: number | string | null | undefined, decimals = 4): string {
  const v = typeof n === 'string' ? Number(n) : n;
  if (v == null || !Number.isFinite(v)) return DASH;
  return v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: decimals });
}

export function fmtPct(n: number | null | undefined, decimals = 2, sign = false): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  const lean = leanOf(n, decimals);
  const s = sign && lean > 0 ? '+' : '';
  return `${s}${(lean === 0 ? 0 : n).toFixed(decimals)}%`;
}

export function shortAddr(a: string | null | undefined, lead = 6, tail = 4): string {
  if (!a) return DASH;
  return a.length <= lead + tail + 1 ? a : `${a.slice(0, lead)}…${a.slice(-tail)}`;
}

export function timeAgo(ts: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** "3h 12m", "2d 4h", for countdowns. */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export function fmtClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false });
}

export function fmtDate(ts: number): string {
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

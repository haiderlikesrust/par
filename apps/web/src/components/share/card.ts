/**
 * A result card, drawn on a canvas: figures in, pixels out.
 *
 * Nothing here knows about React, the wallet or the network, and nothing is
 * sent anywhere: the picture is made in the browser and leaves it only when
 * its owner saves or shares it.
 *
 * Two shapes, two layouts. The wide card puts the figures on the left and the
 * art on the right. The squarer card has no room for that, so the art takes a
 * band across the top and the figures stand on plain paper below it. Either
 * way the art is placed so that its subject is never behind a number.
 */
import { BRAND, type QueueEntryView, type RescueView } from '@app/shared';
import { fmtPx, fmtUsd, leanOf } from '@/lib/format';

export type CardAspect = '16:9' | '4:3';

export const CARD_SIZE: Record<CardAspect, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '4:3': { width: 1600, height: 1200 },
};

/** A trade and how it is going. */
export interface TradeCard {
  kind?: 'trade';
  /** The market as a trader names it, for example `BTC-PERP`. */
  market: string;
  side: 'long' | 'short';
  /** The leverage setting, when it is known. */
  leverage: number | null;
  /** Return on the margin behind the position, in percent. */
  roePct: number;
  pnlUsd: number;
  entryPx: number | null;
  /** The mark price for an open position, the exit price for a closed one. */
  lastPx: number | null;
  pxDecimals?: number;
  /** False while the position is open: the figures are then unrealised. */
  closed: boolean;
  /** When the figures were read, in milliseconds. */
  at: number;
}

/** A top-up the pool sent into a holder's trading account. */
export interface RescueCard {
  kind: 'rescue';
  /** The largest covered market at the time, for example `BTC-PERP`. Null: the account as a whole. */
  market: string | null;
  amountUsd: number;
  /** The room that was left before liquidation when it was sent, in percent. */
  roomLeftPct: number;
  /** The tier's name, as shown on the site. */
  tier: string | null;
  /** When it was sent, in milliseconds. */
  at: number;
}

/** A liquidation the pool is paying back. */
export interface RefundCard {
  kind: 'refund';
  market: string | null;
  paidUsd: number;
  owedUsd: number;
  lossUsd: number;
  /** When the liquidation joined the line, in milliseconds. */
  at: number;
}

export type CardData = TradeCard | RescueCard | RefundCard;

/**
 * What a card says, whatever it is about: a title with a chip beside it, one
 * large figure, a line under it, and a last row of small label-and-value pairs.
 */
export interface CardFace {
  title: string;
  chip: string;
  chipTone: string;
  hero: string;
  heroTone: string;
  /** Under the large figure: a number with a few words beside it. Null: the words alone. */
  amount: string | null;
  note: string;
  /** The last row. Empty: no such row. */
  cells: [string, string][];
  /** Which way the card leans. It picks the weather, and where the dot sits on the radar. */
  mood: -1 | 0 | 1;
}

export interface CardOptions {
  aspect: CardAspect;
  /** A trade's result in dollars. Off shows the return alone, which gives away no size. */
  showAmount: boolean;
  /** The last row: a trade's prices, or the detail of a rescue or a refund. */
  showPrices: boolean;
}

/** The page's own typefaces, as CSS family lists. */
export interface CardFonts {
  display: string;
  sans: string;
  mono: string;
}

/** How heavy the headline face is drawn: the wordmark, and the return. Whoever loads the fonts loads these. */
export const CARD_WEIGHT = { word: 700, hero: 600 } as const;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where the art goes: the whole wide card, or the band across the top of the squarer one. */
interface Stage extends Box {
  /** True for the band: the figures are then below the art, not beside it. */
  band: boolean;
}

type Painter = (ctx: CanvasRenderingContext2D, stage: Stage, mood: -1 | 0 | 1) => void;

export interface CardStyle {
  id: string;
  name: string;
  /** A picture behind the figures… */
  image?: {
    src: string;
    thumb: string;
    /** The middle of the picture's subject, as fractions of its width and height. */
    focus: [number, number];
  };
  /** …or a background drawn here. */
  paint?: Painter;
  /** True when a drawn background is larger than its space and is meant to fade out at the edge. */
  runsOff?: boolean;
}

const INK = {
  page: '#f7f5f1',
  deep: '#efece6',
  quiet: '#ebe7e0',
  dim: '#ddd8cf',
  text: '#1f1c18',
  soft: '#37332d',
  mute: '#6f695f',
  up: '#0f8456',
  down: '#cf3b54',
  brand: '#5b5bd6',
  peach: '#eebe8c',
};

const rgba = (hex: string, alpha: number): string => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255} / ${alpha})`;
};

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The part of each shape that the art may use. */
function stageOf(w: number, h: number): Stage {
  const band = w / h < 1.5;
  return { x: 0, y: 0, w, h: band ? Math.round(h * 0.44) : h, band };
}

/* ------------------------------ backgrounds ------------------------------ */

/** The mark in iris on nothing, `size` square, as the site's logo has it. Returns its width. */
function mark(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): number {
  glyph(ctx, x, y, size, INK.brand);
  return size;
}

/** The mark alone: a ball held up above a soft curve, drawn in a box `size` square. */
function glyph(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, color: string): void {
  const k = size / 32;
  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.arc(x + 16 * k, y + 10.5 * k, 5.25 * k, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 4.5 * k;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(x + 16 * k, y + 15.5 * k, 9.75 * k, 0, Math.PI);
  ctx.stroke();
  ctx.restore();
}

/** Two soft washes of colour, iris high and peach low, as the site has behind its pages. */
const soft: Painter = (ctx, stage) => {
  const wash = (fx: number, fy: number, r: number, hex: string, alpha: number) => {
    const cx = stage.x + stage.w * fx;
    const cy = stage.y + stage.h * fy;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, rgba(hex, alpha));
    g.addColorStop(1, rgba(hex, 0));
    ctx.fillStyle = g;
    ctx.fillRect(stage.x, stage.y, stage.w, stage.h);
  };
  wash(0.78, stage.band ? 0.35 : 0.3, stage.h * 0.75, INK.brand, 0.2);
  wash(0.98, 0.98, stage.h * 0.7, INK.peach, 0.42);
};

/** The mark, very large and very quiet, on the soft washes. */
const lift: Painter = (ctx, stage, mood) => {
  soft(ctx, stage, mood);
  const size = stage.h * (stage.band ? 0.82 : 0.62);
  glyph(ctx, stage.x + stage.w * 0.95 - size, stage.y + (stage.h - size) / 2, size, rgba(INK.brand, 0.14));
};

/** A smooth line that climbs when the card is ahead and slides when it is behind, with a soft fill under it. */
const rise: Painter = (ctx, stage, mood) => {
  const tone = mood < 0 ? INK.down : mood > 0 ? INK.up : INK.brand;
  const left = stage.x + stage.w * (stage.band ? 0.04 : 0.46);
  const right = stage.x + stage.w;
  const top = stage.y + stage.h * 0.2;
  const bottom = stage.y + stage.h * 0.82;
  const n = 48;
  const pts: [number, number][] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    // An easy S with a little texture, so it reads as a market rather than a formula.
    const ease = t * t * (3 - 2 * t);
    const wobble = Math.sin(t * 11.3) * 0.035 + Math.sin(t * 23.9 + 1.3) * 0.018;
    const v = mood < 0 ? 1 - ease : ease;
    pts.push([left + (right - left) * t, bottom - (bottom - top) * Math.min(1, Math.max(0, v * 0.86 + 0.07 + wobble))]);
  }
  const fill = ctx.createLinearGradient(0, top, 0, stage.y + stage.h);
  fill.addColorStop(0, rgba(tone, 0.16));
  fill.addColorStop(1, rgba(tone, 0));
  ctx.beginPath();
  ctx.moveTo(pts[0]![0], stage.y + stage.h);
  for (const [px, py] of pts) ctx.lineTo(px, py);
  ctx.lineTo(right, stage.y + stage.h);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.beginPath();
  pts.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
  ctx.strokeStyle = rgba(tone, 0.85);
  ctx.lineWidth = Math.max(3, stage.h * 0.006);
  ctx.lineJoin = 'round';
  ctx.stroke();
};

/** The radar from the site: rings by distance to liquidation, and the ring where the pool steps in. */
const radar: Painter = (ctx, stage, mood) => {
  soft(ctx, stage, mood);
  // Beside the figures it is a whole scope; above them it is a large one, seen in part.
  const cx = stage.x + stage.w * (stage.band ? 0.74 : 0.8);
  const cy = stage.y + stage.h * (stage.band ? 0.58 : 0.5);
  const outer = stage.h * (stage.band ? 0.92 : 0.35);
  const step = outer / 5;
  const edge = Math.PI * (stage.band ? -0.8 : -0.3);
  const hair = Math.max(1.5, outer * 0.0045);

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, outer, 0, Math.PI * 2);
  ctx.fillStyle = rgba('#ffffff', 0.7);
  ctx.fill();
  ctx.clip();
  // The sweep: a fading wedge behind a bright edge.
  if (typeof ctx.createConicGradient === 'function') {
    const sweep = ctx.createConicGradient(edge - Math.PI * 0.42, cx, cy);
    sweep.addColorStop(0, rgba(INK.brand, 0));
    sweep.addColorStop(0.21, rgba(INK.brand, 0.14));
    sweep.addColorStop(0.2101, rgba(INK.brand, 0));
    sweep.addColorStop(1, rgba(INK.brand, 0));
    ctx.fillStyle = sweep;
    ctx.fillRect(cx - outer, cy - outer, outer * 2, outer * 2);
  }
  ctx.strokeStyle = rgba(INK.brand, 0.6);
  ctx.lineWidth = hair * 1.5;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(edge) * outer, cy + Math.sin(edge) * outer);
  ctx.stroke();
  ctx.restore();

  ctx.lineWidth = hair;
  for (let i = 1; i <= 5; i++) {
    ctx.strokeStyle = rgba(INK.text, i === 5 ? 0.12 : 0.07);
    ctx.beginPath();
    ctx.arc(cx, cy, step * i, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Where the pool steps in.
  ctx.strokeStyle = INK.brand;
  ctx.lineWidth = hair * 1.8;
  ctx.beginPath();
  ctx.arc(cx, cy, step * 0.62, 0, Math.PI * 2);
  ctx.stroke();

  // Other traders, and this one: far out when the trade is ahead, close in when it is behind.
  const dot = (angle: number, at: number, r: number, color: string) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(angle) * step * at, cy + Math.sin(angle) * step * at, r, 0, Math.PI * 2);
    ctx.fill();
  };
  const small = outer * 0.016;
  const others: [number, number][] = stage.band
    ? [[-2.2, 3.6], [-0.5, 2.5], [-1.3, 4.3], [-2.9, 2.2], [-0.2, 4.1]]
    : [[2.3, 3.6], [3.7, 2.4], [0.9, 4.3], [5.4, 3.1], [1.7, 1.8]];
  for (const [angle, at] of others) dot(angle, at, small, rgba(INK.text, 0.22));
  const ahead = mood >= 0;
  const own = ahead ? INK.up : INK.down;
  const bearing = stage.band ? -0.42 : 0.62;
  const reach = ahead ? (stage.band ? 3.2 : 3.8) : 1.3;
  dot(bearing, reach, small * 3.4, rgba(own, 0.18));
  dot(bearing, reach, small * 1.7, own);
};

/** Every look a card can take, in the order the picker shows them. */
export const CARD_STYLES: CardStyle[] = [
  { id: 'soft', name: 'Soft', paint: soft },
  { id: 'rise', name: 'Rise', paint: rise },
  { id: 'lift', name: 'Lift', paint: lift },
  { id: 'radar', name: 'Radar', paint: radar, runsOff: true },
];

/**
 * Paints a style's background alone: the card without its figures. Also what
 * the picker shows for a style that is drawn here.
 */
export function drawBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  style: CardStyle,
  data: CardData,
  image: HTMLImageElement | null,
): void {
  const stage = stageOf(w, h);
  const mood = moodOf(data);
  const ground = style.image ? INK.deep : INK.page;
  ctx.save();
  ctx.fillStyle = ground;
  ctx.fillRect(0, 0, w, h);

  ctx.save();
  ctx.beginPath();
  ctx.rect(stage.x, stage.y, stage.w, stage.h);
  ctx.clip();
  if (style.paint) {
    style.paint(ctx, stage, mood);
  } else if (image && image.naturalWidth > 0 && style.image) {
    // A little larger than it needs to be, so there is room to slide the subject to where the card wants it.
    const scale = Math.max(stage.w / image.naturalWidth, stage.h / image.naturalHeight) * 1.12;
    const dw = image.naturalWidth * scale;
    const dh = image.naturalHeight * scale;
    const [fx, fy] = style.image.focus;
    const dx = clamp(stage.w * (stage.band ? 0.74 : 0.8) - dw * fx, stage.w - dw, 0);
    const dy = clamp(stage.h * 0.5 - dh * fy, stage.h - dh, 0);
    ctx.drawImage(image, stage.x + dx, stage.y + dy, dw, dh);
  }
  ctx.restore();

  if (stage.band && (style.image || style.runsOff)) {
    // The art gives way to plain paper before the figures begin.
    const fade = ctx.createLinearGradient(0, stage.h * 0.5, 0, stage.h);
    fade.addColorStop(0, rgba(ground, 0));
    fade.addColorStop(1, rgba(ground, 1));
    ctx.fillStyle = fade;
    ctx.fillRect(0, stage.h * 0.5, w, stage.h * 0.5 + 1);
  }
  if (style.image) {
    if (!stage.band) {
      // The figures sit on the left: darken that side so they read on any picture.
      const side = ctx.createLinearGradient(0, 0, w, 0);
      side.addColorStop(0, rgba(INK.deep, 0.92));
      side.addColorStop(0.46, rgba(INK.deep, 0.66));
      side.addColorStop(0.8, rgba(INK.deep, 0));
      ctx.fillStyle = side;
      ctx.fillRect(0, 0, w, h);
      const foot = ctx.createLinearGradient(0, h * 0.74, 0, h);
      foot.addColorStop(0, rgba(INK.deep, 0));
      foot.addColorStop(1, rgba(INK.deep, 0.74));
      ctx.fillStyle = foot;
      ctx.fillRect(0, h * 0.74, w, h * 0.26);
    }
    const head = ctx.createLinearGradient(0, 0, 0, h * 0.2);
    head.addColorStop(0, rgba(INK.deep, 0.5));
    head.addColorStop(1, rgba(INK.deep, 0));
    ctx.fillStyle = head;
    ctx.fillRect(0, 0, w, h * 0.2);
  }
  ctx.restore();
}

/* -------------------------------- figures -------------------------------- */

/** +128.40%, +1,284.4%, +12,840%: fewer decimals as the number grows, so it stays one glance long. */
export function fmtReturn(pct: number): string {
  if (!Number.isFinite(pct)) return '—';
  const abs = Math.abs(pct);
  const decimals = abs >= 1000 ? 0 : abs >= 100 ? 1 : 2;
  const lean = leanOf(pct, decimals);
  const text = (lean === 0 ? 0 : abs).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${lean > 0 ? '+' : lean < 0 ? '-' : ''}${text}%`;
}

/** 7 Dec 2026, 05:40 UTC. One clock for everyone who sees the card. */
export function fmtCardDate(at: number): string {
  const d = new Date(at);
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
  return `${date}, ${time} UTC`;
}

/** A trade leans the way its return does. A rescue or a refund is money that arrived. */
export function moodOf(data: CardData): -1 | 0 | 1 {
  return data.kind === 'rescue' || data.kind === 'refund' ? 1 : leanOf(data.roePct);
}

/** The words and figures on a card, before any of it is drawn. */
export function faceOf(data: CardData, options: Pick<CardOptions, 'showAmount' | 'showPrices'>): CardFace {
  if (data.kind === 'rescue') {
    const cells: [string, string][] = [['Room that was left', `${data.roomLeftPct.toFixed(2)}%`]];
    if (data.tier) cells.push(['Tier', data.tier]);
    return {
      title: data.market ?? 'Account',
      chip: 'Rescue',
      chipTone: INK.brand,
      // Iris: this is the pool acting.
      hero: fmtUsd(data.amountUsd, { sign: true }),
      heroTone: INK.brand,
      amount: null,
      note: 'Margin added by the pool, close to liquidation',
      cells: options.showPrices ? cells : [],
      mood: 1,
    };
  }
  if (data.kind === 'refund') {
    const full = data.owedUsd > 0 && data.paidUsd >= data.owedUsd;
    const share = data.owedUsd > 0 ? Math.floor((data.paidUsd / data.owedUsd) * 100) : 0;
    return {
      title: data.market ?? 'Liquidation',
      chip: 'Refund',
      chipTone: INK.up,
      hero: fmtUsd(data.paidUsd, { sign: true }),
      heroTone: INK.up,
      amount: null,
      note: full ? 'Refunded in full after a liquidation' : `Refunded so far, of ${fmtUsd(data.owedUsd)} owed`,
      cells: options.showPrices
        ? [
            ['Liquidation loss', fmtUsd(data.lossUsd)],
            ['Refund', full ? 'Paid in full' : `${share}% paid`],
          ]
        : [],
      mood: 1,
    };
  }
  const lean = leanOf(data.roePct);
  const state = data.closed ? 'realised' : 'unrealised';
  return {
    title: data.market,
    chip: `${data.side === 'long' ? 'Long' : 'Short'}${data.leverage ? ` · ${data.leverage}×` : ''}`,
    chipTone: data.side === 'long' ? INK.up : INK.down,
    hero: fmtReturn(data.roePct),
    heroTone: lean > 0 ? INK.up : lean < 0 ? INK.down : INK.text,
    amount: options.showAmount ? fmtUsd(data.pnlUsd, { sign: true }) : null,
    note: options.showAmount ? `${state} PnL` : `Return on margin, ${state}`,
    cells: options.showPrices
      ? [
          ['Entry price', fmtPx(data.entryPx, data.pxDecimals)],
          [data.closed ? 'Exit price' : 'Mark price', fmtPx(data.lastPx, data.pxDecimals)],
        ]
      : [],
    mood: lean,
  };
}

const marketOf = (coin: string | null): string | null => (coin ? `${coin}-PERP` : null);

/** A rescue as the site lists it, as a card. */
export function rescueCard(r: RescueView): RescueCard {
  return {
    kind: 'rescue',
    market: marketOf(r.coin),
    amountUsd: r.amountUsd,
    roomLeftPct: r.bufferBeforePct,
    tier: r.tier ? r.tier.charAt(0).toUpperCase() + r.tier.slice(1) : null,
    at: r.ts,
  };
}

/** A refund-queue entry as the site lists it, as a card. */
export function refundCard(q: QueueEntryView): RefundCard {
  return { kind: 'refund', market: marketOf(q.coin), paidUsd: q.paidUsd, owedUsd: q.owedUsd, lossUsd: q.lossUsd, at: q.ts };
}

/** The card in a sentence, for a screen reader. */
export function cardLabel(data: CardData): string {
  if (data.kind === 'rescue') return `Rescue card: ${fmtUsd(data.amountUsd)} added to ${data.market ?? 'the account'}`;
  if (data.kind === 'refund') return `Refund card: ${fmtUsd(data.paidUsd)} refunded`;
  return `Result card: ${data.market} ${data.side}, ${fmtReturn(data.roePct)}`;
}

/** The whole card. The canvas must already be the size `CARD_SIZE` gives for the aspect. */
export function drawCard(
  ctx: CanvasRenderingContext2D,
  data: CardData,
  options: CardOptions,
  style: CardStyle,
  fonts: CardFonts,
  image: HTMLImageElement | null,
): void {
  const { width: W, height: H } = CARD_SIZE[options.aspect];
  const stage = stageOf(W, H);
  // One unit is a pixel on the wide card. The squarer card is narrower but taller, so its type gives up less.
  const u = (W / 1920) * (stage.band ? 1.14 : 1);
  const pad = Math.round(W * 0.05);
  const face = faceOf(data, options);
  const tone = face.heroTone;
  const lastRow = face.cells.length > 0;

  ctx.save();
  ctx.clearRect(0, 0, W, H);
  drawBackdrop(ctx, W, H, style, data, image);

  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  if (style.image) {
    // A soft shadow keeps type off a busy picture without a box behind it.
    ctx.shadowColor = rgba(INK.deep, 0.6);
    ctx.shadowBlur = 26 * u;
  }

  const font = (weight: number, size: number, family: string) => `${weight} ${size}px ${family}`;
  /** The height of capitals and figures in the current font. */
  const capOf = (sample = 'H0'): number => {
    const m = ctx.measureText(sample);
    return m.actualBoundingBoxAscent > 0 ? m.actualBoundingBoxAscent : 0;
  };
  const spaced = (px: number) => {
    // Not every browser can track type on a canvas; the card is fine without it.
    if ('letterSpacing' in ctx) (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${px}px`;
  };

  /* header: who */
  const wordSize = 62 * u;
  ctx.font = font(CARD_WEIGHT.word, wordSize, fonts.display);
  spaced(-wordSize * 0.02);
  // The tile is half again as tall as the capital beside it, and centred on it.
  const cap = capOf('M') || wordSize * 0.7;
  const headBase = pad + cap;
  const tile = Math.round(cap * 1.5);
  const markWidth = mark(ctx, pad, headBase - cap / 2 - tile / 2, tile);
  ctx.fillStyle = INK.text;
  ctx.fillText(BRAND.name.toLowerCase(), pad + markWidth + wordSize * 0.3, headBase);
  spaced(0);

  /* footer: where, and when */
  const footSize = 27 * u;
  const footBase = H - pad;
  ctx.font = font(500, footSize, fonts.mono);
  ctx.fillStyle = INK.soft;
  ctx.fillText(BRAND.domain, pad, footBase);
  const domainWidth = ctx.measureText(BRAND.domain).width;
  ctx.font = font(400, footSize, fonts.sans);
  ctx.fillStyle = INK.mute;
  ctx.fillText(BRAND.tagline, pad + domainWidth + 30 * u, footBase);
  ctx.font = font(400, footSize * 0.94, fonts.mono);
  ctx.textAlign = 'right';
  ctx.fillText(fmtCardDate(data.at), W - pad, footBase);
  ctx.textAlign = 'left';

  /* the figures, as one block */
  const column = (W - pad * 2) * (stage.band ? 0.86 : 0.6);
  const marketSize = 48 * u;
  const chipSize = 28 * u;
  const chipHeight = 52 * u;
  const heroText = face.hero;
  let heroSize = 244 * u;
  ctx.font = font(CARD_WEIGHT.hero, heroSize, fonts.display);
  spaced(-heroSize * 0.02);
  const heroWidth = ctx.measureText(heroText).width;
  if (heroWidth > column) heroSize = Math.floor((heroSize * column) / heroWidth);
  ctx.font = font(CARD_WEIGHT.hero, heroSize, fonts.display);
  spaced(-heroSize * 0.02);
  const heroCap = capOf('0') || heroSize * 0.7;
  const heroInk = ctx.measureText(heroText);
  // A comma hangs below the line the figures stand on, and at this size it reaches the next row.
  const heroDrop = Math.max(0, heroInk.actualBoundingBoxDescent || 0);
  // A sign has empty room on its left. Take it out, so the figure starts on the edge the rest stands on.
  const heroX = pad + (heroInk.actualBoundingBoxLeft || 0);
  spaced(0);

  const amountSize = 50 * u;
  const noteSize = 28 * u;
  const labelSize = 26 * u;
  const valueSize = 40 * u;
  const rows = {
    market: chipHeight,
    hero: heroCap,
    amount: (face.amount != null ? amountSize : noteSize) * 0.74,
    prices: lastRow && !stage.band ? labelSize * 0.74 + 16 * u + valueSize * 0.74 : 0,
  };
  const gaps = {
    hero: 40 * u,
    amount: Math.max(36 * u, heroDrop + 20 * u),
    prices: lastRow && !stage.band ? 56 * u : 0,
  };
  const block = rows.market + gaps.hero + rows.hero + gaps.amount + rows.amount + gaps.prices + rows.prices;
  // Beside the art: centred between the header and the footer. Below it: centred in what the band leaves.
  const top = stage.band ? stage.h - 30 * u : headBase + 30 * u;
  const bottom = footBase - footSize - 34 * u;
  let y = top + Math.max(0, bottom - top - block) * 0.5;

  // Market, and which way and how hard.
  ctx.font = font(600, marketSize, fonts.sans);
  ctx.fillStyle = INK.text;
  const marketCap = capOf() || marketSize * 0.72;
  ctx.fillText(face.title, pad, y + (chipHeight + marketCap) / 2);
  const marketWidth = ctx.measureText(face.title).width;

  const sideTone = face.chipTone;
  const chip = face.chip;
  ctx.font = font(600, chipSize, fonts.sans);
  const chipWidth = ctx.measureText(chip).width + 44 * u;
  const chipX = pad + marketWidth + 26 * u;
  ctx.save();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = rgba(sideTone, 0.16);
  ctx.beginPath();
  ctx.roundRect(chipX, y, chipWidth, chipHeight, chipHeight / 2);
  ctx.fill();
  ctx.restore();
  ctx.fillStyle = sideTone;
  ctx.fillText(chip, chipX + 22 * u, y + (chipHeight + (capOf('L') || chipSize * 0.72)) / 2);
  y += rows.market + gaps.hero;

  // The return: the one thing the card is for.
  ctx.font = font(CARD_WEIGHT.hero, heroSize, fonts.display);
  spaced(-heroSize * 0.02);
  ctx.fillStyle = tone;
  ctx.fillText(heroText, heroX, y + heroCap);
  spaced(0);
  y += rows.hero + gaps.amount;

  // The same result in dollars, or a word on what the large figure is.
  if (face.amount != null) {
    ctx.font = font(500, amountSize, fonts.mono);
    ctx.fillStyle = INK.text;
    const amount = face.amount;
    const base = y + rows.amount;
    ctx.fillText(amount, pad, base);
    const amountWidth = ctx.measureText(amount).width;
    ctx.font = font(400, noteSize, fonts.sans);
    ctx.fillStyle = INK.mute;
    ctx.fillText(face.note, pad + amountWidth + 22 * u, base);
  } else {
    ctx.font = font(400, noteSize, fonts.sans);
    ctx.fillStyle = INK.mute;
    ctx.fillText(face.note, pad, y + rows.amount);
  }
  const amountBase = y + rows.amount;
  y += rows.amount + gaps.prices;

  if (lastRow) {
    const cells = face.cells;
    const widths = cells.map(([label, value]) => {
      ctx.font = font(400, labelSize, fonts.sans);
      const labelWidth = ctx.measureText(label).width;
      ctx.font = font(500, valueSize, fonts.mono);
      return Math.max(labelWidth, ctx.measureText(value).width);
    });
    const between = 72 * u;
    // Under the dollars on the wide card; level with them, against the right edge, on the other.
    const valueBase = stage.band ? amountBase : y + labelSize * 0.74 + 16 * u + valueSize * 0.74;
    let x = stage.band ? W - pad - widths.reduce((a, b) => a + b, 0) - between * (cells.length - 1) : pad;
    cells.forEach(([label, value], i) => {
      ctx.font = font(400, labelSize, fonts.sans);
      ctx.fillStyle = INK.mute;
      ctx.fillText(label, x, valueBase - valueSize * 0.74 - 16 * u);
      ctx.font = font(500, valueSize, fonts.mono);
      ctx.fillStyle = INK.text;
      ctx.fillText(value, x, valueBase);
      x += (widths[i] ?? 0) + between;
    });
  }

  ctx.restore();
}

/** A name for the saved file: liftd-btc-perp-long-20261207.png, or liftd-rescue-btc-perp-20261207.png. */
export function cardFileName(data: CardData): string {
  const day = new Date(data.at).toISOString().slice(0, 10).replace(/-/g, '');
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const brand = BRAND.name.toLowerCase();
  if (data.kind === 'rescue' || data.kind === 'refund') {
    return `${brand}-${data.kind}${data.market ? `-${slug(data.market)}` : ''}-${day}.png`;
  }
  return `${brand}-${slug(data.market)}-${data.side}-${day}.png`;
}

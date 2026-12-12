'use client';

import { useEffect, useRef, useState } from 'react';
import { BRAND } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { Modal, Segmented } from '@/components/ui/primitives';
import { cx } from '@/lib/format';
import {
  CARD_SIZE,
  CARD_STYLES,
  CARD_WEIGHT,
  cardFileName,
  cardLabel,
  drawBackdrop,
  drawCard,
  moodOf,
  type CardAspect,
  type CardData,
  type CardFonts,
  type CardStyle,
} from './card';

/** What the picker remembers between cards: the look, not the figures. */
interface Prefs {
  style: string | null;
  aspect: CardAspect;
  showAmount: boolean;
  showPrices: boolean;
}

const PREFS_KEY = 'mayday.card.v1';
const DEFAULTS: Prefs = { style: null, aspect: '16:9', showAmount: true, showPrices: true };

function readPrefs(): Prefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULTS;
    const p = JSON.parse(raw) as Partial<Prefs>;
    return {
      style: typeof p.style === 'string' && CARD_STYLES.some((s) => s.id === p.style) ? p.style : null,
      aspect: p.aspect === '4:3' ? '4:3' : '16:9',
      showAmount: p.showAmount !== false,
      showPrices: p.showPrices !== false,
    };
  } catch {
    return DEFAULTS;
  }
}

function savePrefs(p: Prefs): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // Private windows may refuse storage. The card still works; it just forgets the look.
  }
}

/** The page's typefaces, by the names the stylesheet gives them, loaded and ready to draw with. */
async function loadFonts(): Promise<CardFonts> {
  const css = getComputedStyle(document.documentElement);
  const family = (name: string, fallback: string) =>
    [css.getPropertyValue(name).trim(), fallback].filter(Boolean).join(', ');
  const fonts: CardFonts = {
    display: family('--font-headline', 'system-ui, sans-serif'),
    sans: family('--font-plex-sans', 'system-ui, sans-serif'),
    mono: family('--font-plex-mono', 'ui-monospace, monospace'),
  };
  // A canvas draws with whatever is loaded at that instant, and falls back silently if a face is not.
  const sample = `${BRAND.name} Long Short Rescue Refund +-0123456789.,%$×·`;
  await Promise.all(
    [
      `${CARD_WEIGHT.word} 64px ${fonts.display}`,
      `${CARD_WEIGHT.hero} 64px ${fonts.display}`,
      `400 28px ${fonts.sans}`,
      `600 28px ${fonts.sans}`,
      `400 28px ${fonts.mono}`,
      `500 28px ${fonts.mono}`,
    ].map((f) => document.fonts.load(f, sample).catch(() => undefined)),
  );
  return fonts;
}

const pictures = new Map<string, Promise<HTMLImageElement | null>>();

/** A background picture, fetched once. Null if it cannot be had: the card is then drawn on plain dark. */
function loadPicture(src: string): Promise<HTMLImageElement | null> {
  let pending = pictures.get(src);
  if (!pending) {
    pending = new Promise((resolve) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => {
        pictures.delete(src);
        resolve(null);
      };
      img.src = src;
    });
    pictures.set(src, pending);
  }
  return pending;
}

const toBlob = (canvas: HTMLCanvasElement): Promise<Blob | null> =>
  new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));

/** A style's background, small, for the picker. */
function Swatch({ style, data }: { style: CardStyle; data: CardData }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (style.image) return;
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    // The drawn backgrounds are quiet and keep to the right: show that side, closer, so each can be told apart this small.
    const zoom = 1.7;
    ctx.save();
    ctx.setTransform(zoom, 0, 0, zoom, -320 * (zoom - 1), -90 * (zoom - 1));
    drawBackdrop(ctx, 320, 180, style, data, null);
    ctx.restore();
  }, [style, data]);

  if (style.image) {
    // A plain picture from this site's own files, already the size it is shown at.
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={style.image.thumb} alt="" width={320} height={180} decoding="async" className="block h-full w-full object-cover" />;
  }
  return <canvas ref={ref} width={320} height={180} className="block h-full w-full" />;
}

const TITLE = { trade: 'Share this trade', rescue: 'Share this rescue', refund: 'Share this refund' } as const;

/** The card maker, for a trade, a rescue or a refund. Named for the first of them, which came first. */
export function PnlCardDialog({ data, onClose }: { data: CardData | null; onClose: () => void }) {
  return (
    <Modal open={!!data} onClose={onClose} title={TITLE[data?.kind ?? 'trade']} width={980}>
      {/* Mounted per opening, so each card starts from the saved look and a fresh picture. */}
      {data && <CardMaker data={data} />}
    </Modal>
  );
}

function CardMaker({ data }: { data: CardData }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const looks = useRef<HTMLDivElement>(null);
  /** The card as a finished file, once the current look has been drawn. */
  const made = useRef<{ look: string; file: File } | null>(null);
  const [prefs, setPrefs] = useState<Prefs>(readPrefs);
  const [drawn, setDrawn] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [canShareFiles] = useState(
    () => typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' && typeof navigator.share === 'function',
  );
  const [canCopy] = useState(
    () => typeof ClipboardItem !== 'undefined' && typeof navigator !== 'undefined' && !!navigator.clipboard?.write,
  );

  const kind = data.kind ?? 'trade';
  // With no look chosen yet, the weather follows the result, and a rescue gets the life ring.
  const fallback = kind === 'rescue' ? 'lifering' : moodOf(data) < 0 ? 'storm' : 'dawn';
  const style = CARD_STYLES.find((s) => s.id === (prefs.style ?? fallback)) ?? CARD_STYLES[0]!;
  const { aspect, showAmount, showPrices } = prefs;
  const size = CARD_SIZE[aspect];
  /** Everything that decides how the card looks, as one string: the finished file is kept under it. */
  const look = `${data.at}|${style.id}|${aspect}|${showAmount}|${showPrices}`;

  const update = (patch: Partial<Prefs>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    savePrefs(next);
  };

  useEffect(() => {
    let stale = false;
    made.current = null;
    const paint = async () => {
      const fonts = await loadFonts();
      const el = canvas.current;
      const ctx = el?.getContext('2d');
      if (stale || !el || !ctx) return;
      const { width, height } = CARD_SIZE[aspect];
      const options = { aspect, showAmount, showPrices };
      if (el.width !== width || el.height !== height) {
        el.width = width;
        el.height = height;
      }
      // Draw at once on plain dark, then again when the picture has arrived.
      drawCard(ctx, data, options, style, fonts, null);
      setDrawn(true);
      if (style.image) {
        const picture = await loadPicture(style.image.src);
        if (stale) return;
        if (picture) drawCard(ctx, data, options, style, fonts, picture);
      }
      // Made into a file now, not at the press: a phone only lets a page copy or share in the instant of the tap.
      const blob = await toBlob(el);
      if (!stale && blob) made.current = { look, file: new File([blob], cardFileName(data), { type: 'image/png' }) };
    };
    void paint();
    return () => {
      stale = true;
    };
  }, [data, style, aspect, showAmount, showPrices, look]);

  // Where the looks are one row to swipe through, start with the chosen one in view.
  useEffect(() => {
    const row = looks.current;
    const chosen = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || !chosen || row.scrollWidth <= row.clientWidth) return;
    row.scrollLeft = chosen.offsetLeft - (row.clientWidth - chosen.offsetWidth) / 2;
  }, [style.id]);

  // A word on what just happened, cleared after a moment.
  useEffect(() => {
    if (!note) return;
    const id = setTimeout(() => setNote(null), 2400);
    return () => clearTimeout(id);
  }, [note]);

  const file = async (): Promise<File | null> => {
    if (made.current?.look === look) return made.current.file;
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx) return null;
    // Pressed before this look was ready: draw it here, picture and all, so what is saved is what was chosen.
    const [fonts, picture] = await Promise.all([loadFonts(), style.image ? loadPicture(style.image.src) : null]);
    const { width, height } = CARD_SIZE[aspect];
    if (el.width !== width || el.height !== height) {
      el.width = width;
      el.height = height;
    }
    drawCard(ctx, data, { aspect, showAmount, showPrices }, style, fonts, picture);
    const blob = await toBlob(el);
    return blob ? new File([blob], cardFileName(data), { type: 'image/png' }) : null;
  };

  const download = async () => {
    const f = await file();
    if (!f) return setNote('Could not make the picture.');
    const url = URL.createObjectURL(f);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setNote('Saved to your downloads.');
  };

  const copy = async () => {
    try {
      // Handed over as a promise, so the browser is asked while the press still counts as one.
      const picture: Promise<Blob> = file().then((f) => {
        if (!f) throw new Error('no picture');
        return f;
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': picture })]);
      setNote('Copied. Paste it into a post or a chat.');
    } catch {
      setNote('The browser would not copy it. Download it instead.');
    }
  };

  const share = async () => {
    const f = await file();
    if (!f) return setNote('Could not make the picture.');
    if (!navigator.canShare({ files: [f] })) return setNote('This device cannot share a picture. Download it instead.');
    try {
      await navigator.share({ files: [f] });
    } catch {
      // Closing the share sheet is not an error worth a message.
    }
  };

  return (
    <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
      {/* The canvas is the card: what is shown here, at full size, is what is saved. */}
      <div className="min-w-0 flex-1">
        <div
          className="relative mx-auto w-full overflow-hidden rounded-lg border border-deep-700 bg-deep-950"
          style={{ aspectRatio: `${size.width} / ${size.height}`, maxWidth: aspect === '4:3' ? 560 : undefined }}
        >
          <canvas
            ref={canvas}
            width={size.width}
            height={size.height}
            role="img"
            aria-label={cardLabel(data)}
            className={cx('block h-full w-full transition-opacity duration-300', drawn ? 'opacity-100' : 'opacity-0')}
          />
        </div>
        <p className="mt-3 text-xs leading-relaxed text-chalk-500">
          Drawn in your browser from {kind === 'trade' ? 'this position' : `this ${kind}, which is already public on the site`}.
          Nothing is uploaded: the picture goes only where you send it.
        </p>
      </div>

      <div className="flex shrink-0 flex-col gap-5 lg:w-[272px]">
        <div>
          <div className="eyebrow mb-2">Style</div>
          {/* One row to swipe through where the dialog is narrow, a small grid beside the card where it is wide. */}
          <div
            ref={looks}
            className="no-scrollbar relative -mx-1 flex gap-2 overflow-x-auto px-1 lg:mx-0 lg:grid lg:grid-cols-3 lg:overflow-visible lg:p-0"
          >
            {CARD_STYLES.map((s) => {
              const on = s.id === style.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={on}
                  data-style={s.id}
                  onClick={() => update({ style: s.id })}
                  className="group flex w-24 shrink-0 flex-col gap-1.5 text-left lg:w-auto"
                >
                  <span
                    className={cx(
                      'block aspect-video w-full overflow-hidden rounded-sm border transition-colors',
                      on ? 'border-chalk-100' : 'border-deep-700 group-hover:border-deep-500',
                    )}
                  >
                    <Swatch style={s} data={data} />
                  </span>
                  <span className={cx('truncate text-[11.5px]', on ? 'text-chalk-100' : 'text-chalk-400')}>{s.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div className="eyebrow mb-2">Shape</div>
          <Segmented<CardAspect>
            value={aspect}
            onChange={(id) => update({ aspect: id })}
            options={[
              { id: '16:9', label: 'Wide · 16:9' },
              { id: '4:3', label: 'Classic · 4:3' },
            ]}
          />
        </div>

        <div className="flex flex-col gap-2.5">
          {/* A rescue or a refund is its amount: there is no card without it. */}
          {kind === 'trade' && (
            <label className="flex cursor-pointer items-center gap-2.5 text-[13px] text-chalk-200">
              <input
                type="checkbox"
                checked={showAmount}
                onChange={(e) => update({ showAmount: e.target.checked })}
                className="h-4 w-4 accent-chalk-200"
              />
              Show the result in dollars
            </label>
          )}
          <label className="flex cursor-pointer items-center gap-2.5 text-[13px] text-chalk-200">
            <input
              type="checkbox"
              checked={showPrices}
              onChange={(e) => update({ showPrices: e.target.checked })}
              className="h-4 w-4 accent-chalk-200"
            />
            {data.kind === 'rescue' || data.kind === 'refund'
              ? 'Show the details'
              : `Show entry and ${data.closed ? 'exit' : 'mark'} price`}
          </label>
        </div>

        <div className="flex flex-col gap-2">
          <Button variant="primary" size="md" block onClick={() => void download()}>
            Download PNG
          </Button>
          <div className="flex gap-2">
            {canCopy && (
              <Button variant="secondary" size="md" block onClick={() => void copy()}>
                Copy picture
              </Button>
            )}
            {canShareFiles && (
              <Button variant="secondary" size="md" block onClick={() => void share()}>
                Share…
              </Button>
            )}
          </div>
          <p className="min-h-4 text-xs text-chalk-400" role="status">
            {note}
          </p>
        </div>
      </div>
    </div>
  );
}

import { PAGE } from './palette';

/**
 * A picture of the chart to keep or share. The chart draws itself on a
 * see-through canvas, so the picture is put together here: the page's own
 * background, one line saying what it shows, and the chart below it.
 */

const CAPTION_HEIGHT = 34;
const CAPTION_PAD = 12;
const CAPTION_COLOR = '#b5bfcd';
const RULE_COLOR = '#212937';

/**
 * `shot` is the chart's own screenshot, which is sized in device pixels;
 * `cssWidth` is how wide the chart is on the page, to work out the ratio
 * between the two so the caption comes out the same size as the chart's text.
 */
export function composePicture(shot: HTMLCanvasElement, cssWidth: number, caption: string, font: string): HTMLCanvasElement {
  const ratio = cssWidth > 0 ? shot.width / cssWidth : 1;
  const band = Math.round(CAPTION_HEIGHT * ratio);
  const out = document.createElement('canvas');
  out.width = shot.width;
  out.height = shot.height + band;
  const ctx = out.getContext('2d');
  if (!ctx) return shot;
  ctx.fillStyle = PAGE;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(shot, 0, band);
  // A hairline between the caption and the chart.
  ctx.fillStyle = RULE_COLOR;
  ctx.fillRect(0, band - Math.max(1, Math.round(ratio)), out.width, Math.max(1, Math.round(ratio)));
  ctx.fillStyle = CAPTION_COLOR;
  ctx.font = `500 ${Math.round(12 * ratio)}px ${font}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(caption, Math.round(CAPTION_PAD * ratio), Math.round(band / 2), out.width - Math.round(CAPTION_PAD * ratio) * 2);
  return out;
}

/** Hand the picture to the browser as a PNG download. */
export function savePicture(canvas: HTMLCanvasElement, filename: string): void {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // The browser has the file by the next tick; the address is no longer needed after that.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }, 'image/png');
}

/** "2026-12-07 14:32" in UTC or in the visitor's zone, for the caption. */
export function captionDate(ms: number, utc: boolean): string {
  const date = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: utc ? 'UTC' : undefined,
  }).format(ms);
  return utc ? `${date} UTC` : date;
}

/** "20261207-1432", for the file name. Always UTC, so names sort the same everywhere. */
export function fileStamp(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}-${two(d.getUTCHours())}${two(d.getUTCMinutes())}`;
}

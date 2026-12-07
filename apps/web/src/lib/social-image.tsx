/**
 * The picture a link to the site unfurls into, and the token's logo.
 *
 * Both are drawn here from the brand file, so a rename or a new tagline
 * changes them with everything else. The renderer behind `ImageResponse` is
 * not a browser: it reads no stylesheet and no CSS variables, lays out with
 * flexbox only, and wants `display: flex` on anything with two children. The
 * colours below are the ones in `globals.css`, written out.
 */
import { ImageResponse } from 'next/og';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BRAND } from '@app/shared';

const DEEP_900 = '#0d1118';
const DEEP_800 = '#171d27';
const DEEP_700 = '#212937';
const DEEP_600 = '#2c3647';
const CHALK_100 = '#eef1f6';
const CHALK_300 = '#b5bfcd';
const CHALK_400 = '#929db0';
const CHALK_500 = '#7c89a0';
const SIGNAL = '#ff5a1f';
const SIGNAL_400 = '#ff7d4d';
const SIGNAL_INK = '#1c0a02';
const UP = '#2fd9a4';
const DOWN = '#ff4d6d';
const WARN = '#ffc233';

/** The faces the site itself uses, from files: the renderer cannot use the web fonts a browser is sent. */
const fontFile = (family: string, file: string) =>
  readFile(join(process.cwd(), 'node_modules', '@fontsource', family, 'files', file));

const [headlineFont, wordmarkFont, monoFont] = await Promise.all([
  fontFile('outfit', 'outfit-latin-600-normal.woff'),
  fontFile('outfit', 'outfit-latin-700-normal.woff'),
  fontFile('ibm-plex-mono', 'ibm-plex-mono-latin-500-normal.woff'),
]);

/** Headlines at 600 and the wordmark at 700, in ordinary case, as on the site. */
const FONTS = [
  { name: 'Outfit', data: headlineFont, weight: 600 as const, style: 'normal' as const },
  { name: 'Outfit', data: wordmarkFont, weight: 700 as const, style: 'normal' as const },
  { name: 'Plex Mono', data: monoFont, weight: 500 as const, style: 'normal' as const },
];

export const SOCIAL_SIZE = { width: 1200, height: 630 };
export const SOCIAL_ALT = `${BRAND.name}. ${BRAND.tagline} A radar whose centre is liquidation, with the ${BRAND.name} line drawn around it.`;

/** Where the site lives, as it should be printed: the deployment's own address when it has one. */
function printedHost(): string {
  try {
    const host = new URL(process.env.NEXT_PUBLIC_SITE_URL ?? BRAND.siteUrl).host;
    return host.startsWith('localhost') || host.startsWith('127.') ? BRAND.domain : host;
  } catch {
    return BRAND.domain;
  }
}

/* --------------------------------- the dial -------------------------------- */

const CX = 912;
const CY = 315;
const BEZEL = 244;
/** Everything on the dial is placed in tenths of a percent of the bezel, so the dial can be resized in one place. */
const U = BEZEL / 1000;
/** The Mayday line. */
const LINE = 287 * U;
const RINGS = [488 * U, 705 * U, 915 * U];
/** Where the arm stands. Its trail lies behind it, over the position being rescued. */
const ARM = 92;

const round = (n: number): number => Math.round(n * 10) / 10;

/** A point at a bearing (degrees clockwise from straight up) and a distance from the centre. */
const at = (deg: number, r: number): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [round(CX + r * Math.sin(a)), round(CY - r * Math.cos(a))];
};

const TICKS = Array.from({ length: 72 }, (_, i) => {
  const deg = i * 5;
  const major = deg % 30 === 0;
  return { deg, major, outer: at(deg, BEZEL), inner: at(deg, major ? BEZEL - 13 : BEZEL - 6) };
});

const TRAIL = Array.from({ length: 15 }, (_, i) => {
  const from = at(ARM - 60 + i * 4, BEZEL);
  const to = at(ARM - 56 + i * 4, BEZEL);
  return {
    d: `M${CX} ${CY}L${from[0]} ${from[1]}A${BEZEL} ${BEZEL} 0 0 1 ${to[0]} ${to[1]}Z`,
    opacity: Math.round(0.3 * ((i + 1) / 15) ** 1.7 * 100) / 100,
  };
});

/** Open positions: green can be rescued, amber can only be refunded, grey holds no cover. */
const BLIPS: { deg: number; r: number; fill: string; size?: number }[] = [
  { deg: 14, r: 790, fill: UP },
  { deg: 116, r: 735, fill: CHALK_500 },
  { deg: 138, r: 510, fill: UP, size: 8 },
  { deg: 160, r: 850, fill: UP },
  { deg: 188, r: 425, fill: WARN },
  { deg: 214, r: 690, fill: UP, size: 9 },
  { deg: 262, r: 815, fill: CHALK_500 },
  { deg: 294, r: 590, fill: UP },
  { deg: 320, r: 875, fill: WARN, size: 8 },
  { deg: 342, r: 410, fill: UP },
  { deg: 232, r: 165, fill: WARN, size: 8 },
];

/** The position the picture is about: it reached the line, was sent margin, and is on its way back out. */
const RESCUED = at(50, 500 * U);
const RESCUED_AT_LINE = at(50, LINE);

function Dial() {
  const armTip = at(ARM, BEZEL);
  return (
    <svg
      width={SOCIAL_SIZE.width}
      height={SOCIAL_SIZE.height}
      viewBox={`0 0 ${SOCIAL_SIZE.width} ${SOCIAL_SIZE.height}`}
      style={{ position: 'absolute', left: 0, top: 0 }}
    >
      <defs>
        <pattern id="grid" width="42" height="42" patternUnits="userSpaceOnUse">
          <path d="M42 0H0V42" fill="none" stroke={DEEP_700} strokeWidth="1" />
        </pattern>
        {/* The grid is loudest behind the dial and gone under the words. */}
        <linearGradient id="grid-fade" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor={DEEP_900} stopOpacity="1" />
          <stop offset="0.5" stopColor={DEEP_900} stopOpacity="0.82" />
          <stop offset="1" stopColor={DEEP_900} stopOpacity="0.35" />
        </linearGradient>
        <radialGradient id="halo" cx={CX} cy={CY} r="420" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={SIGNAL} stopOpacity="0.16" />
          <stop offset="1" stopColor={SIGNAL} stopOpacity="0" />
        </radialGradient>
        <radialGradient id="face" cx={CX} cy={CY} r={BEZEL} gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={DEEP_800} />
          <stop offset="1" stopColor={DEEP_900} />
        </radialGradient>
        <radialGradient id="core" cx={CX} cy={CY} r="52" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={DOWN} stopOpacity="0.5" />
          <stop offset="1" stopColor={DOWN} stopOpacity="0" />
        </radialGradient>
      </defs>

      <rect width="1200" height="630" fill="url(#grid)" />
      <rect width="1200" height="630" fill="url(#grid-fade)" />
      <rect width="1200" height="630" fill="url(#halo)" />

      {/* the face and the ticks round its bezel */}
      <circle cx={CX} cy={CY} r={BEZEL} fill="url(#face)" stroke={DEEP_600} strokeWidth="1.5" />
      {TICKS.map((t) => (
        <line
          key={t.deg}
          x1={t.outer[0]}
          y1={t.outer[1]}
          x2={t.inner[0]}
          y2={t.inner[1]}
          stroke={CHALK_400}
          strokeOpacity="0.5"
          strokeWidth={t.major ? 2 : 1}
        />
      ))}

      {/* rings of equal distance from liquidation, and the cross-hairs */}
      {RINGS.map((r) => (
        <circle key={r} cx={CX} cy={CY} r={r} fill="none" stroke={CHALK_400} strokeOpacity="0.22" strokeWidth="1.2" />
      ))}
      <path
        d={`M${CX} ${CY - BEZEL + 16}V${CY + BEZEL - 16}M${CX - BEZEL + 16} ${CY}H${CX + BEZEL - 16}`}
        fill="none"
        stroke={CHALK_400}
        strokeOpacity="0.22"
        strokeDasharray="2 8"
      />

      {/* liquidation: the centre */}
      <circle cx={CX} cy={CY} r="52" fill="url(#core)" />
      <circle cx={CX} cy={CY} r="5" fill={DOWN} />

      {/* the arm and its trail */}
      {TRAIL.map((w) => (
        <path key={w.d} d={w.d} fill={SIGNAL} fillOpacity={w.opacity} />
      ))}
      <line x1={CX} y1={CY} x2={armTip[0]} y2={armTip[1]} stroke={SIGNAL} strokeWidth="2" strokeOpacity="0.9" />

      {/* the Mayday line */}
      <circle cx={CX} cy={CY} r={LINE} fill="none" stroke={SIGNAL} strokeWidth="3" />

      {BLIPS.map((b) => {
        const [x, y] = at(b.deg, b.r * U);
        return <circle key={b.deg} cx={x} cy={y} r={b.size ?? 6.5} fill={b.fill} stroke={DEEP_900} strokeWidth="2.5" />;
      })}

      {/* the rescue: a ring where it touched the line, a track back out, and the position itself */}
      <circle cx={RESCUED_AT_LINE[0]} cy={RESCUED_AT_LINE[1]} r="17" fill="none" stroke={SIGNAL} strokeWidth="2.5" />
      <circle cx={RESCUED_AT_LINE[0]} cy={RESCUED_AT_LINE[1]} r="29" fill="none" stroke={SIGNAL} strokeOpacity="0.4" strokeWidth="2" />
      <line
        x1={RESCUED_AT_LINE[0]}
        y1={RESCUED_AT_LINE[1]}
        x2={RESCUED[0]}
        y2={RESCUED[1]}
        stroke={UP}
        strokeWidth="2.5"
        strokeDasharray="3 7"
        strokeLinecap="round"
      />
      <circle cx={RESCUED[0]} cy={RESCUED[1]} r="11" fill={UP} stroke={DEEP_900} strokeWidth="3" />
    </svg>
  );
}

/* --------------------------------- the mark -------------------------------- */

/** A square above a ball: the distress signal the logo is made of. */
function Mark({ height, fill }: { height: number; fill: string }) {
  return (
    <svg width={round((height * 17) / 32)} height={height} viewBox="0 0 17 32">
      <rect x="0" y="0" width="17" height="17" fill={fill} />
      <circle cx="8.5" cy="26.5" r="5.5" fill={fill} />
    </svg>
  );
}

/** SOS in Morse, as the site's footer has it. */
function Morse() {
  const DOT = 7;
  const DASH = 24;
  const marks = [DOT, DOT, DOT, 0, DASH, DASH, DASH, 0, DOT, DOT, DOT];
  return (
    <div style={{ display: 'flex', alignItems: 'center' }}>
      {marks.map((w, i) => (
        <div
          key={i}
          style={{ width: w === 0 ? 8 : w, height: 5, marginRight: 6, background: w === 0 ? 'transparent' : SIGNAL }}
        />
      ))}
    </div>
  );
}

/* -------------------------------- the images ------------------------------- */

/** The tagline's sentences, one to a line: "Trade at 100×." / "Call Mayday." */
const HEADLINE = BRAND.tagline.match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [BRAND.tagline];

export function socialImage(): ImageResponse {
  const label = { fontFamily: 'Plex Mono', fontSize: 19, letterSpacing: 3.2, textTransform: 'uppercase' as const };
  return new ImageResponse(
    (
      <div
        style={{
          position: 'relative',
          display: 'flex',
          width: '100%',
          height: '100%',
          background: DEEP_900,
          color: CHALK_100,
          fontFamily: 'Plex Mono',
        }}
      >
        <Dial />

        {/* lettering on the dial */}
        <div
          style={{
            ...label,
            position: 'absolute',
            right: SOCIAL_SIZE.width - (CX - LINE - 14),
            top: CY - 13,
            fontSize: 17,
            color: SIGNAL,
          }}
        >
          {`${BRAND.name} line`}
        </div>
        <div
          style={{
            position: 'absolute',
            left: RESCUED[0] + 22,
            top: RESCUED[1] - 26,
            display: 'flex',
            flexDirection: 'column',
            fontSize: 17,
            letterSpacing: 1.4,
          }}
        >
          <div style={{ color: CHALK_100 }}>BTC 20× LONG</div>
          <div style={{ color: SIGNAL_400, marginTop: 3 }}>+$412 MARGIN</div>
        </div>

        {/* the words */}
        <div
          style={{
            position: 'absolute',
            left: 64,
            top: 58,
            bottom: 56,
            width: 590,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center' }}>
            {/* The mark stands as tall as the wordmark's capitals. */}
            <Mark height={38} fill={SIGNAL} />
            <div
              style={{
                marginLeft: 15,
                fontFamily: 'Outfit',
                fontWeight: 700,
                fontSize: 54,
                lineHeight: 1,
                letterSpacing: -1.1,
              }}
            >
              {BRAND.name}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ ...label, display: 'flex', alignItems: 'center', color: SIGNAL }}>
              <div style={{ width: 34, height: 2, marginRight: 14, background: SIGNAL }} />
              Perps on Orderly
            </div>
            <div
              style={{
                marginTop: 18,
                display: 'flex',
                flexDirection: 'column',
                fontFamily: 'Outfit',
                fontWeight: 600,
                fontSize: 84,
                lineHeight: 1.06,
                letterSpacing: -2,
                whiteSpace: 'nowrap',
              }}
            >
              {HEADLINE.map((line, i) => (
                <div key={line} style={{ color: i === HEADLINE.length - 1 && i > 0 ? SIGNAL : CHALK_100 }}>
                  {line}
                </div>
              ))}
            </div>
            <div
              style={{
                marginTop: 26,
                width: 520,
                fontSize: 21,
                lineHeight: 1.45,
                color: CHALK_300,
              }}
            >
              {`Hold ${BRAND.cashtag}. A fee-funded pool adds margin before a liquidation where it can, and queues a refund where it cannot.`}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center' }}>
            <Morse />
            <div style={{ ...label, marginLeft: 12, color: CHALK_100, whiteSpace: 'nowrap' }}>{printedHost()}</div>
          </div>
        </div>

        {/* the small print, in the corner the dial leaves free */}
        <div
          style={{
            ...label,
            position: 'absolute',
            right: 44,
            bottom: 34,
            fontSize: 14,
            letterSpacing: 2,
            color: CHALK_500,
            whiteSpace: 'nowrap',
          }}
        >
          Best effort. No guarantees.
        </div>
      </div>
    ),
    { ...SOCIAL_SIZE, fonts: FONTS },
  );
}

export const TOKEN_LOGO_SIZE = 1000;

/**
 * The mark on a signal-orange square, as the browser tab's icon has it: the
 * token's logo at full size, and the icon a phone puts on its home screen.
 * Wallets and phones round the corners themselves, so the square is left square.
 */
export function tokenLogo(size: number = TOKEN_LOGO_SIZE): ImageResponse {
  const height = Math.round(size * 0.6);
  return new ImageResponse(
    (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '100%',
          height: '100%',
          background: SIGNAL,
        }}
      >
        <Mark height={height} fill={SIGNAL_INK} />
      </div>
    ),
    { width: size, height: size },
  );
}

import { AbsoluteFill } from 'remotion';
import { useBrandFonts } from '../fonts';
import { C, F, RGB, mono, rgba } from '../theme';

/**
 * Still images for Parry's X profile: the round profile picture and the
 * 3:1 header. Rendered with `npm run social`.
 *
 * X shows the profile picture as a circle and lays it over the bottom-left
 * of the header, so the mark sits well inside the circle and that corner of
 * the header is left empty.
 */

/* The mark, with the same geometry as apps/web/src/components/brand/Logo.tsx. */
const STRIKE = 'M2.2 5h7.6l5.9 9.6L27 0h8L19.8 19.8h-8.4z';
const LINE = 'M.7 22.8H29V28H.7z';
const LEAN = 'translate(3.9 0) skewX(-8)';
const MARK_W = 39.6;
const MARK_H = 28;

const Mark: React.FC<{ height: number; color: string; style?: React.CSSProperties }> = ({ height, color, style }) => (
  <svg
    viewBox={`0 0 ${MARK_W} ${MARK_H}`}
    width={(height * MARK_W) / MARK_H}
    height={height}
    fill={color}
    style={{ display: 'block', overflow: 'visible', ...style }}
  >
    <g transform={LEAN}>
      <path d={STRIKE} />
      <path d={LINE} />
    </g>
  </svg>
);

/** A fine grain, so flat colour and soft glows survive X's compression without banding. */
const Grain: React.FC<{ id: string; alpha?: number }> = ({ id, alpha = 0.05 }) => (
  <svg width="100%" height="100%" style={{ position: 'absolute', inset: 0 }}>
    <filter id={id}>
      <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" stitchTiles="stitch" />
      <feColorMatrix values={`0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 ${alpha} 0`} />
    </filter>
    <rect width="100%" height="100%" filter={`url(#${id})`} />
  </svg>
);

const grid = (size: number, alpha: number): React.CSSProperties => ({
  backgroundImage: `linear-gradient(to right, rgba(255,255,255,${alpha}) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,${alpha}) 1px, transparent 1px)`,
  backgroundSize: `${size}px ${size}px`,
});

/* ------------------------------ profile picture ---------------------------- */

export const AVATAR = 800;
/** Halfway between centring the box of the mark and centring its weight. */
const MARK_NUDGE = 'translate(6px, -10px)';

/** The mark in ink on lime: a solid shape that still reads at 24 pixels. */
export const XAvatar: React.FC = () => (
  <AbsoluteFill style={{ background: 'radial-gradient(circle at 36% 28%, #e0ff7a 0%, #c8ff2e 48%, #aee316 100%)' }}>
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      {/* nudged up and right: the bar makes the mark bottom-heavy and the lean pulls it left */}
      <Mark height={296} color={C.limeInk} style={{ transform: MARK_NUDGE }} />
    </AbsoluteFill>
    <Grain id="grain-avatar" alpha={0.04} />
  </AbsoluteFill>
);

/** The same picture the other way round: the mark in lime on the page colour. */
export const XAvatarDark: React.FC = () => (
  <AbsoluteFill style={{ background: C.page }}>
    <AbsoluteFill
      style={{
        ...grid(50, 0.045),
        maskImage: 'radial-gradient(circle at 50% 50%, black 0%, transparent 62%)',
        WebkitMaskImage: 'radial-gradient(circle at 50% 50%, black 0%, transparent 62%)',
      }}
    />
    <AbsoluteFill
      style={{ background: `radial-gradient(circle at 50% 52%, ${rgba(RGB.lime, 0.26)} 0%, ${rgba(RGB.lime, 0.07)} 34%, transparent 60%)` }}
    />
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      <Mark
        height={296}
        color={C.lime}
        style={{ transform: MARK_NUDGE, filter: `drop-shadow(0 0 46px ${rgba(RGB.lime, 0.45)})` }}
      />
    </AbsoluteFill>
    <Grain id="grain-avatar-dark" />
  </AbsoluteFill>
);

/* ---------------------------------- header --------------------------------- */

export const BANNER_W = 1500;
export const BANNER_H = 500;

const PARRY_Y = 296;
const LIQ_Y = 366;
const HIT_X = 1200;

const FALL = `M880 118 926 140 960 128 1004 184 1038 168 1082 228 1112 214 1154 270 1174 260 ${HIT_X} ${PARRY_Y}`;
const RISE = `M${HIT_X} ${PARRY_Y} 1240 256 1272 270 1318 214 1352 228 1400 172 1434 186 1480 138 1500 128`;
const GHOST = `M${HIT_X} ${PARRY_Y} 1230 330 1250 346 1278 382 1304 420`;
const AREA = `${RISE} L1500 ${PARRY_Y} L${HIT_X} ${PARRY_Y} Z`;

const headline = (extra: React.CSSProperties): React.CSSProperties => ({
  fontFamily: `'${F.display}', sans-serif`,
  fontWeight: 800,
  fontStretch: '118%',
  fontVariationSettings: "'wdth' 118",
  letterSpacing: '-0.035em',
  lineHeight: 0.95,
  fontSize: 82,
  whiteSpace: 'nowrap',
  ...extra,
});

export const XBanner: React.FC = () => {
  const ready = useBrandFonts();
  if (!ready) return null;

  return (
    <AbsoluteFill style={{ background: C.page }}>
      {/* a faint grid that fades out toward the edges */}
      <AbsoluteFill
        style={{
          ...grid(50, 0.04),
          maskImage: 'radial-gradient(ellipse 75% 95% at 62% 40%, black 0%, transparent 78%)',
          WebkitMaskImage: 'radial-gradient(ellipse 75% 95% at 62% 40%, black 0%, transparent 78%)',
        }}
      />
      {/* light: one bloom behind the rescue, a fainter one where the profile picture sits */}
      <AbsoluteFill
        style={{ background: `radial-gradient(ellipse 34% 62% at 82% 52%, ${rgba(RGB.lime, 0.17)} 0%, transparent 70%)` }}
      />
      <AbsoluteFill
        style={{ background: `radial-gradient(ellipse 30% 70% at 10% 100%, ${rgba(RGB.lime, 0.07)} 0%, transparent 70%)` }}
      />

      {/* the rescue, drawn: price falls, meets the Parry line, and is turned away */}
      <svg width={BANNER_W} height={BANNER_H} viewBox={`0 0 ${BANNER_W} ${BANNER_H}`} style={{ position: 'absolute', inset: 0 }}>
        <defs>
          <linearGradient id="x-fall" x1="880" y1="0" x2={HIT_X} y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#bcc4cb" stopOpacity="0" />
            <stop offset="0.14" stopColor="#bcc4cb" />
            <stop offset="0.6" stopColor={C.warn} />
            <stop offset="1" stopColor={C.down} />
          </linearGradient>
          <linearGradient id="x-area" x1="0" y1="128" x2="0" y2={PARRY_Y} gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={C.lime} stopOpacity="0.3" />
            <stop offset="1" stopColor={C.lime} stopOpacity="0.03" />
          </linearGradient>
          <linearGradient id="x-line" x1="820" y1="0" x2="980" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={C.lime} stopOpacity="0" />
            <stop offset="1" stopColor={C.lime} />
          </linearGradient>
          <linearGradient id="x-liq" x1="820" y1="0" x2="980" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={C.down} stopOpacity="0" />
            <stop offset="1" stopColor={C.down} stopOpacity="0.75" />
          </linearGradient>
          <filter id="x-glow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="7" />
          </filter>
        </defs>

        {/* liquidation line */}
        <line x1="820" x2={BANNER_W} y1={LIQ_Y} y2={LIQ_Y} stroke="url(#x-liq)" strokeWidth="1.5" strokeDasharray="6 7" />
        <text x="960" y={LIQ_Y + 21} fill={C.down} style={mono(12.5, { letterSpacing: '0.16em', fontWeight: 600 })}>
          LIQUIDATION
        </text>

        {/* the Parry line */}
        <line x1="820" x2={BANNER_W} y1={PARRY_Y} y2={PARRY_Y} stroke="url(#x-line)" strokeWidth="2" />
        <text x="960" y={PARRY_Y - 12} fill={C.lime} style={mono(12.5, { letterSpacing: '0.16em', fontWeight: 600 })}>
          PARRY LINE
        </text>

        {/* where it was heading */}
        <path d={GHOST} fill="none" stroke={C.down} strokeOpacity="0.6" strokeWidth="2.5" strokeDasharray="3 8" strokeLinecap="round" />

        <path d={AREA} fill="url(#x-area)" />
        <path d={FALL} fill="none" stroke="url(#x-fall)" strokeWidth="3.5" strokeLinejoin="round" strokeLinecap="round" />
        {/* the turn, with its own glow */}
        <path d={RISE} fill="none" stroke={C.lime} strokeOpacity="0.55" strokeWidth="7" strokeLinejoin="round" strokeLinecap="round" filter="url(#x-glow)" />
        <path d={RISE} fill="none" stroke={C.lime} strokeWidth="3.5" strokeLinejoin="round" strokeLinecap="round" />

        {/* impact */}
        <circle cx={HIT_X} cy={PARRY_Y} r="34" fill="none" stroke={C.lime} strokeOpacity="0.16" strokeWidth="2" />
        <circle cx={HIT_X} cy={PARRY_Y} r="20" fill="none" stroke={C.lime} strokeOpacity="0.4" strokeWidth="2" />
        <circle cx={HIT_X} cy={PARRY_Y} r="8" fill={C.lime} stroke={C.page} strokeWidth="3" />

        {/* what Parry did */}
        <rect x="1262" y={PARRY_Y + 16} width="176" height="34" rx="17" fill={C.lime} />
        <text
          x="1350"
          y={PARRY_Y + 38.5}
          textAnchor="middle"
          fill={C.limeInk}
          style={mono(13.5, { letterSpacing: '0.1em', fontWeight: 700 })}
        >
          + MARGIN SENT
        </text>
      </svg>

      {/* the line, top-left, clear of the profile picture below it */}
      <div style={{ position: 'absolute', left: 84, top: 86 }}>
        <div style={headline({ color: C.text })}>Get hit.</div>
        <div
          style={headline({
            color: C.lime,
            fontStyle: 'italic',
            marginTop: 4,
            textShadow: `0 0 70px ${rgba(RGB.lime, 0.3)}`,
          })}
        >
          Don&rsquo;t get wiped.
        </div>
        <div
          style={{
            marginTop: 22,
            fontFamily: `'${F.body}', sans-serif`,
            fontWeight: 500,
            fontSize: 21,
            color: C.text2,
            whiteSpace: 'nowrap',
          }}
        >
          Perps on Hyperliquid, protected by <span style={{ color: C.text }}>$PARRY</span>.
        </div>
      </div>

      {/* where to find it */}
      <div style={{ position: 'absolute', right: 70, top: 72, ...mono(15, { letterSpacing: '0.08em', color: C.text3 }) }}>
        useparry.trade
      </div>

      <Grain id="grain-banner" />
    </AbsoluteFill>
  );
};

/* ---------------------------------- preview -------------------------------- */

export const PREVIEW_H = 830;
/** On X the picture is about 22% of the header's width and hangs over its bottom-left corner. */
const PIC = 333;

/**
 * Roughly how X lays the two out together, to check the crop: the round
 * picture over the header's bottom-left corner. Not for upload.
 */
export const XPreview: React.FC = () => {
  const ready = useBrandFonts();
  if (!ready) return null;
  return (
    <AbsoluteFill style={{ background: '#000' }}>
      <div style={{ position: 'absolute', left: 0, top: 0, width: BANNER_W, height: BANNER_H, overflow: 'hidden' }}>
        <XBanner />
      </div>
      <div
        style={{
          position: 'absolute',
          left: 40,
          top: BANNER_H - PIC / 2,
          width: PIC,
          height: PIC,
          borderRadius: '50%',
          overflow: 'hidden',
          boxShadow: '0 0 0 10px #000',
        }}
      >
        <div
          style={{
            width: AVATAR,
            height: AVATAR,
            transform: `scale(${PIC / AVATAR})`,
            transformOrigin: '0 0',
            position: 'relative',
          }}
        >
          <XAvatar />
        </div>
      </div>
      <div
        style={{
          position: 'absolute',
          left: 44,
          top: BANNER_H + PIC / 2 + 22,
          fontFamily: `'${F.body}', sans-serif`,
          color: C.text,
        }}
      >
        <div style={{ fontSize: 44, fontWeight: 800 }}>Parry</div>
        <div style={{ fontSize: 32, fontWeight: 500, color: C.text3, marginTop: 4 }}>@useparryhl</div>
      </div>
    </AbsoluteFill>
  );
};

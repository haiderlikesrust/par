/**
 * Brand tokens. Change a colour here and it changes everywhere in the film.
 */
export const C = {
  page: '#090a0c',
  panel: '#0e1013',
  raised: '#13161a',
  border: '#21262c',
  borderStrong: '#2e353c',
  text: '#f3f5f6',
  text2: '#bcc4cb',
  text3: '#7c858d',
  lime: '#c8ff2e',
  limeInk: '#0c1002',
  up: '#bdf23c',
  down: '#ff5470',
  warn: '#ffb224',
} as const;

/** Same colours as [r, g, b], for mixing and rgba(). */
export const RGB = {
  lime: [200, 255, 46],
  up: [189, 242, 60],
  down: [255, 84, 112],
  warn: [255, 178, 36],
  text: [243, 245, 246],
  text2: [188, 196, 203],
  white: [255, 255, 255],
} as const;

export const rgba = (c: readonly number[], a: number) =>
  `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${a})`;

export const mixRgb = (a: readonly number[], b: readonly number[], t: number): number[] => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** Font family names registered in fonts.ts. */
export const F = {
  display: 'Parry Archivo',
  body: 'Parry Geist',
  mono: 'Parry Geist Mono',
} as const;

/** Display type: Archivo ExtraBold italic, expanded, tight. */
export const display = (size: number, extra: React.CSSProperties = {}): React.CSSProperties => ({
  fontFamily: `'${F.display}', sans-serif`,
  fontWeight: 800,
  fontStyle: 'italic',
  fontStretch: '118%',
  fontVariationSettings: "'wdth' 118",
  letterSpacing: '-0.035em',
  lineHeight: 0.95,
  fontSize: size,
  textTransform: 'uppercase',
  whiteSpace: 'nowrap',
  ...extra,
});

/** Numbers and small caps labels: Geist Mono, tabular. */
export const mono = (size: number, extra: React.CSSProperties = {}): React.CSSProperties => ({
  fontFamily: `'${F.mono}', monospace`,
  fontWeight: 500,
  fontVariantNumeric: 'tabular-nums',
  fontFeatureSettings: "'tnum' 1",
  fontSize: size,
  lineHeight: 1,
  whiteSpace: 'nowrap',
  ...extra,
});

/** Small caps label in mono. */
export const eyebrow = (size: number, extra: React.CSSProperties = {}): React.CSSProperties =>
  mono(size, { letterSpacing: '0.14em', textTransform: 'uppercase', ...extra });

export const body = (size: number, extra: React.CSSProperties = {}): React.CSSProperties => ({
  fontFamily: `'${F.body}', sans-serif`,
  fontWeight: 500,
  fontSize: size,
  lineHeight: 1.2,
  whiteSpace: 'nowrap',
  ...extra,
});

export const W = 1920;
export const H = 1080;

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

const PAPER_900 = '#f7f5f1';
const PAPER_850 = '#ffffff';
const PAPER_750 = '#f3f1ec';
const PAPER_700 = '#ebe7e0';
const INK_100 = '#1f1c18';
const INK_300 = '#54504a';
const INK_400 = '#6f695f';
const INK_500 = '#7f796e';
const BRAND_COLOR = '#5b5bd6';
const BRAND_400 = '#4c4cca';
const BRAND_900 = '#eeeefb';
const BRAND_INK = '#ffffff';
const UP = '#0f8456';
const UP_900 = '#e5f3eb';
const DOWN = '#cf3b54';

/** The faces the site itself uses, from files kept beside this one: the renderer cannot use the web fonts a browser is sent. */
const fontFile = (file: string) => readFile(join(process.cwd(), 'src', 'lib', 'fonts', file));

const [medium, semibold, bold] = await Promise.all([
  fontFile('plus-jakarta-sans-latin-500-normal.woff'),
  fontFile('plus-jakarta-sans-latin-600-normal.woff'),
  fontFile('plus-jakarta-sans-latin-700-normal.woff'),
]);

const FONTS = [
  { name: 'Jakarta', data: medium, weight: 500 as const, style: 'normal' as const },
  { name: 'Jakarta', data: semibold, weight: 600 as const, style: 'normal' as const },
  { name: 'Jakarta', data: bold, weight: 700 as const, style: 'normal' as const },
];

export const SOCIAL_SIZE = { width: 1200, height: 630 };
export const SOCIAL_ALT = `${BRAND.name}. ${BRAND.tagline} A position near liquidation is lifted back up by the pool.`;

/** Where the site lives, as it should be printed: the deployment's own address when it has one. */
function printedHost(): string {
  try {
    const host = new URL(process.env.NEXT_PUBLIC_SITE_URL ?? BRAND.siteUrl).host;
    return host.startsWith('localhost') || host.startsWith('127.') ? BRAND.domain : host;
  } catch {
    return BRAND.domain;
  }
}

/* --------------------------------- the mark -------------------------------- */

/** A ball held up above a soft curve, as `components/brand/Logo.tsx` draws it. */
function Mark({ size, ink }: { size: number; ink: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32">
      <circle cx="16" cy="10.5" r="5.25" fill={ink} />
      <path d="M6.25 15.5a9.75 9.75 0 0 0 19.5 0" fill="none" stroke={ink} strokeWidth="4.5" strokeLinecap="round" />
    </svg>
  );
}

/* -------------------------------- the images ------------------------------- */

/** The tagline, a sentence to a line. */
const HEADLINE = BRAND.tagline.match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [BRAND.tagline];

/** The example card on the right: a position the pool reached and lifted. */
function ExampleCard() {
  const row = { display: 'flex', alignItems: 'center' } as const;
  return (
    <div
      style={{
        position: 'absolute',
        right: 64,
        top: 92,
        width: 420,
        display: 'flex',
        flexDirection: 'column',
        padding: '30px 32px',
        borderRadius: 32,
        background: PAPER_850,
        border: `1.5px solid ${PAPER_700}`,
        boxShadow: '0 30px 70px -30px rgba(56, 44, 30, 0.35)',
      }}
    >
      <div style={row}>
        <div style={{ display: 'flex', width: 34, height: 34, borderRadius: 17, background: '#f7931a' }} />
        <div style={{ marginLeft: 14, fontSize: 24, fontWeight: 600, color: INK_100 }}>BTC-PERP</div>
        <div
          style={{
            marginLeft: 12,
            display: 'flex',
            padding: '5px 13px',
            borderRadius: 20,
            background: UP_900,
            color: UP,
            fontSize: 17,
            fontWeight: 600,
          }}
        >
          Long · 20×
        </div>
      </div>

      <div style={{ marginTop: 34, fontSize: 18, color: INK_500 }}>Room before liquidation</div>
      <div style={{ ...row, marginTop: 6 }}>
        <div style={{ fontSize: 76, fontWeight: 600, letterSpacing: -2.5, color: INK_100, lineHeight: 1 }}>3%</div>
        <div
          style={{
            marginLeft: 16,
            display: 'flex',
            padding: '6px 14px',
            borderRadius: 20,
            background: UP_900,
            color: UP,
            fontSize: 18,
            fontWeight: 600,
          }}
        >
          +$412 margin added
        </div>
      </div>

      {/* the bar: liquidation on the left, the lift line, and how far the pool put the position back */}
      <div style={{ position: 'relative', display: 'flex', marginTop: 64, height: 14 }}>
        <div style={{ position: 'absolute', left: 0, right: 0, top: 0, height: 14, borderRadius: 7, background: PAPER_750 }} />
        <div style={{ position: 'absolute', left: 0, top: 0, width: 16, height: 14, borderRadius: 7, background: DOWN, opacity: 0.7 }} />
        <div style={{ position: 'absolute', left: 92, top: 0, width: 170, height: 14, background: UP, opacity: 0.75, borderRadius: 7 }} />
        <div style={{ position: 'absolute', left: 90, top: -34, width: 3, height: 52, borderRadius: 2, background: BRAND_COLOR }} />
        <div
          style={{
            position: 'absolute',
            left: 90,
            top: -62,
            display: 'flex',
            padding: '4px 12px',
            borderRadius: 14,
            background: BRAND_COLOR,
            color: BRAND_INK,
            fontSize: 15,
            fontWeight: 600,
          }}
        >
          Lift line
        </div>
        <div
          style={{
            position: 'absolute',
            left: 250,
            top: -6,
            width: 26,
            height: 26,
            borderRadius: 13,
            background: INK_100,
            border: `5px solid ${PAPER_850}`,
            boxShadow: '0 3px 10px rgba(56, 44, 30, 0.3)',
          }}
        />
      </div>
      <div style={{ ...row, marginTop: 20, justifyContent: 'space-between', fontSize: 15, color: INK_500 }}>
        <div>Liquidation</div>
        <div>Opened at 4.4%</div>
      </div>
    </div>
  );
}

export function socialImage(): ImageResponse {
  return new ImageResponse(
    (
      <div
        style={{
          position: 'relative',
          display: 'flex',
          width: '100%',
          height: '100%',
          background: PAPER_900,
          color: INK_100,
          fontFamily: 'Jakarta',
        }}
      >
        {/* two soft washes of colour, as the site has behind its pages */}
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: 1200,
            height: 630,
            display: 'flex',
            backgroundImage:
              'radial-gradient(circle at 78% 30%, rgba(91, 91, 214, 0.14), rgba(91, 91, 214, 0) 45%), radial-gradient(circle at 96% 96%, rgba(238, 190, 140, 0.28), rgba(238, 190, 140, 0) 40%)',
          }}
        />

        <ExampleCard />

        <div
          style={{
            position: 'absolute',
            left: 68,
            top: 62,
            bottom: 58,
            width: 600,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <Mark size={70} ink={BRAND_COLOR} />
            <div style={{ marginLeft: 10, fontWeight: 700, fontSize: 50, lineHeight: 1, letterSpacing: -2.2 }}>
              {BRAND.name.toLowerCase()}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                fontWeight: 600,
                fontSize: 82,
                lineHeight: 1.06,
                letterSpacing: -3,
                whiteSpace: 'nowrap',
              }}
            >
              {HEADLINE.map((line, i) => (
                <div key={line} style={{ color: i === HEADLINE.length - 1 && i > 0 ? INK_400 : INK_100 }}>
                  {line}
                </div>
              ))}
            </div>
            <div style={{ marginTop: 26, width: 520, fontSize: 23, lineHeight: 1.45, fontWeight: 500, color: INK_300 }}>
              {`Hold ${BRAND.cashtag} and a pool funded by trading fees adds margin before a liquidation, or refunds the loss over time.`}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center' }}>
            <div
              style={{
                display: 'flex',
                padding: '9px 20px',
                borderRadius: 24,
                background: BRAND_900,
                color: BRAND_400,
                fontSize: 21,
                fontWeight: 600,
              }}
            >
              {printedHost()}
            </div>
            <div style={{ marginLeft: 18, fontSize: 17, color: INK_500, fontWeight: 500 }}>Best effort. No guarantees.</div>
          </div>
        </div>
      </div>
    ),
    { ...SOCIAL_SIZE, fonts: FONTS },
  );
}

export const TOKEN_LOGO_SIZE = 1000;

/**
 * The mark on a full iris square: the token's logo at full size, the icon a
 * phone puts on its home screen, and the app icons. Wallets and phones round
 * the corners themselves, so the square is left square, and the mark keeps
 * well inside it so any crop leaves it whole.
 */
export function tokenLogo(size: number = TOKEN_LOGO_SIZE): ImageResponse {
  return new ImageResponse(
    (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '100%',
          height: '100%',
          background: BRAND_COLOR,
        }}
      >
        <Mark size={Math.round(size * 0.56)} ink={BRAND_INK} />
      </div>
    ),
    { width: size, height: size },
  );
}

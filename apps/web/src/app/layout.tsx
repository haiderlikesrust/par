import type { Metadata, Viewport } from 'next';
import { Geist_Mono, Plus_Jakarta_Sans } from 'next/font/google';
import type { ReactNode } from 'react';
import { BRAND } from '@app/shared';
import { THEME_COLOR, THEME_SCRIPT } from '@/lib/theme-script';
import { Providers } from './providers';
import './globals.css';

/** Headlines, the wordmark and everything you read: soft, open letters in ordinary case. */
const sans = Plus_Jakarta_Sans({ variable: '--font-jakarta', subsets: ['latin'] });
/** Every number. */
const mono = Geist_Mono({ variable: '--font-geist-mono', subsets: ['latin'] });

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3100'),
  openGraph: { siteName: BRAND.name, type: 'website' },
  twitter: { card: 'summary_large_image' },
  title: {
    default: `${BRAND.name} — ${BRAND.tagline}`,
    template: `%s · ${BRAND.name}`,
  },
  description: `Perps on Orderly from your Solana wallet. Hold ${BRAND.cashtag} and a pool funded by trading fees adds margin before a liquidation where it can, and refunds the loss over time where it cannot. Neither is guaranteed.`,
  applicationName: BRAND.name,
};

export const viewport: Viewport = {
  themeColor: THEME_COLOR.light,
  colorScheme: 'light dark',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // The script below may have written the visitor's theme on this element before React arrives.
    <html lang="en" className={`${sans.variable} ${mono.variable} h-full`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="flex min-h-full flex-col">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}

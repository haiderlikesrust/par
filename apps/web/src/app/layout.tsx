import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Mono, IBM_Plex_Sans, Outfit } from 'next/font/google';
import { Suspense, type ReactNode } from 'react';
import { BRAND } from '@app/shared';
import { Header } from '@/components/layout/Header';
import { LaunchBanner } from '@/components/layout/LaunchBanner';
import { Providers } from './providers';
import './globals.css';

/** Headlines, the wordmark and the one big figure on a result card: round, even letters in ordinary case. */
const display = Outfit({ variable: '--font-headline', subsets: ['latin'] });
/** Everything you read. */
const sans = IBM_Plex_Sans({ variable: '--font-plex-sans', subsets: ['latin'] });
/** Every number, and the small labels. */
const mono = IBM_Plex_Mono({
  variable: '--font-plex-mono',
  subsets: ['latin'],
  weight: ['400', '500', '600'],
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3100'),
  openGraph: { siteName: BRAND.name, type: 'website' },
  twitter: { card: 'summary_large_image' },
  title: {
    default: `${BRAND.name} — ${BRAND.tagline}`,
    template: `%s · ${BRAND.name}`,
  },
  description: `Trade perps at up to 100× on Orderly. Hold ${BRAND.cashtag} and a fee-funded pool adds margin before a liquidation where it can, and queues a refund where it cannot. Neither is guaranteed.`,
  applicationName: BRAND.name,
};

export const viewport: Viewport = {
  themeColor: '#0d1118',
  colorScheme: 'dark',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${sans.variable} ${mono.variable} h-full`}>
      <body className="flex min-h-full flex-col">
        <Providers>
          <Header />
          {/* Reading the path suspends on routes with dynamic params, so it sits in its own boundary. */}
          <Suspense fallback={null}>
            <LaunchBanner />
          </Suspense>
          {/* Leaves room for the phone tab bar. */}
          <div className="flex flex-1 flex-col pb-[calc(3.5rem+env(safe-area-inset-bottom))] md:pb-0">
            {children}
          </div>
        </Providers>
      </body>
    </html>
  );
}

import type { Metadata, Viewport } from 'next';
import { Archivo, Geist, Geist_Mono } from 'next/font/google';
import { Suspense, type ReactNode } from 'react';
import { Header } from '@/components/layout/Header';
import { LaunchBanner } from '@/components/layout/LaunchBanner';
import { Providers } from './providers';
import './globals.css';

const geistSans = Geist({ variable: '--font-geist-sans', subsets: ['latin'] });
const geistMono = Geist_Mono({ variable: '--font-geist-mono', subsets: ['latin'] });
const archivo = Archivo({
  variable: '--font-archivo',
  subsets: ['latin'],
  axes: ['wdth'],
  style: ['normal', 'italic'],
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:3100'),
  openGraph: { siteName: 'Parry', type: 'website' },
  twitter: { card: 'summary_large_image' },
  title: {
    default: 'Parry — Get hit. Don’t get wiped.',
    template: '%s · Parry',
  },
  description:
    'Trade perps on Hyperliquid. Hold $PARRY and a fee-funded pool tops up your margin before liquidation, and queues a refund if it comes anyway.',
  applicationName: 'Parry',
};

export const viewport: Viewport = {
  themeColor: '#090a0c',
  colorScheme: 'dark',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} ${archivo.variable} h-full`}
    >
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

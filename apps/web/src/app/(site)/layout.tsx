import { Suspense, type ReactNode } from 'react';
import { LaunchBanner } from '@/components/layout/LaunchBanner';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { SiteHeader } from '@/components/layout/SiteHeader';

/** The front page: its own light header and footer, and no app rail. */
export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader />
      <Suspense fallback={null}>
        <LaunchBanner />
      </Suspense>
      <main className="flex-1">{children}</main>
      <SiteFooter />
    </>
  );
}

import { Suspense, type ReactNode } from 'react';
import { AppPhoneBar, AppPhoneBarFallback, AppRail, AppRailFallback } from '@/components/layout/AppNav';
import { LaunchBanner } from '@/components/layout/LaunchBanner';
import { TopBar } from '@/components/layout/TopBar';

/**
 * The app: a slim rail of pages down the left on a wide screen, a bar across
 * the top of the content, and a floating tab bar at the thumb on a phone.
 */
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1">
      {/* Reading the path suspends on routes with dynamic params, so it sits in its own boundary. */}
      <Suspense fallback={<AppRailFallback />}>
        <AppRail />
      </Suspense>

      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <Suspense fallback={null}>
          <LaunchBanner />
        </Suspense>
        {/* Leaves room for the phone tab bar. */}
        <main className="flex flex-1 flex-col pb-[calc(5rem+env(safe-area-inset-bottom))] md:pb-0">{children}</main>
      </div>

      <Suspense fallback={<AppPhoneBarFallback />}>
        <AppPhoneBar />
      </Suspense>
    </div>
  );
}

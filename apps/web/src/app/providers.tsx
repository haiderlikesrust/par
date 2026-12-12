'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { BrowserAlerts } from '@/components/alerts/BrowserAlerts';
import { WalletProviders } from '@/components/venue/WalletProviders';

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 2_000,
            retry: 1,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <WalletProviders>
        {/* Draws nothing: browser notifications for the connected wallet, when the visitor switched them on. */}
        <BrowserAlerts />
        {children}
      </WalletProviders>
    </QueryClientProvider>
  );
}

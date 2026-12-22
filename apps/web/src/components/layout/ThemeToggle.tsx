'use client';

import { useEffect } from 'react';
import { MoonIcon, SunIcon } from '@/components/ui/icons';
import { cx } from '@/lib/format';
import { setTheme, useTheme } from '@/lib/theme';
import { THEME_COLOR } from '@/lib/theme-script';

/**
 * One round button that turns the lights down or up. The icon is picked by
 * the stylesheet, not by script, so it is the right one from the first paint.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const theme = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';

  // The browser's bars take the page's colour. The server could only guess light.
  useEffect(() => {
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
  }, [theme]);

  return (
    <button
      type="button"
      onClick={() => setTheme(next)}
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
      className={cx(
        'flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-400 transition-colors hover:bg-paper-750 hover:text-ink-100',
        className,
      )}
    >
      <MoonIcon size={17} className="dark:hidden" />
      <SunIcon size={17} className="hidden dark:block" />
    </button>
  );
}

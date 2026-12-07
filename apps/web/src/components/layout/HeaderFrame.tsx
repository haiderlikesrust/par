'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/**
 * The bar itself. At the top of a page it is clear, so the page starts at the
 * very top of the screen; once the page moves under it, it takes a fill and a
 * hairline so what scrolls past stays readable.
 *
 * The trading screen does not scroll and is built of ruled cells, so there the
 * hairline is always on: it is that screen's top edge.
 */
export function HeaderFrame({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Written straight to the element: the bar's content has no reason to render again on scroll.
    const sync = () => {
      el.dataset.scrolled = window.scrollY > 4 ? 'true' : 'false';
    };
    sync();
    window.addEventListener('scroll', sync, { passive: true });
    return () => window.removeEventListener('scroll', sync);
  }, []);

  return (
    <header
      ref={ref}
      // 60px tall, border included; the terminal's height is computed from the same figure.
      className="sticky top-0 z-30 h-15 border-b border-transparent transition-[background-color,border-color] duration-300 data-[scrolled=true]:border-deep-700/70 data-[scrolled=true]:bg-deep-900/80 data-[scrolled=true]:backdrop-blur-xl [body:has([data-terminal])_&]:border-deep-700/70"
    >
      {children}
    </header>
  );
}

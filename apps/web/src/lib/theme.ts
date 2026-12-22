'use client';

import { useSyncExternalStore } from 'react';
import { THEME_COLOR, THEME_KEY, type Theme } from './theme-script';

export type { Theme };

/**
 * Light or dark: the visitor's choice, kept in the browser and written on the
 * page's root element, where the stylesheet reads it. Light until they say
 * otherwise.
 */

const listeners = new Set<() => void>();

const current = (): Theme => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

/** Paint the page in a theme. Colours change at once, not each at its own pace. */
function apply(theme: Theme): void {
  const root = document.documentElement;
  if (current() !== theme) {
    root.dataset.themeSwitching = '';
    if (theme === 'dark') root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    // Reading a style makes the browser apply the new colours while transitions are still off.
    void getComputedStyle(root).backgroundColor;
    requestAnimationFrame(() => delete root.dataset.themeSwitching);
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
  for (const l of listeners) l();
}

export function setTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage is refused: the choice lasts until the page is reloaded.
  }
  apply(theme);
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  // Changed in another tab of the site: follow it here.
  const onStorage = (e: StorageEvent) => {
    if (e.key === THEME_KEY) apply(e.newValue === 'dark' ? 'dark' : 'light');
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** The theme on screen. Light on the server and during hydration. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, current, () => 'light');
}

/**
 * Light or dark, decided before the page is painted.
 *
 * Kept apart from `theme.ts` because the server puts the script into the
 * page's HTML, and that file runs in the browser only.
 */

export type Theme = 'light' | 'dark';

export const THEME_KEY = 'liftd.theme';

/** The page's own colour, for the browser's bars around it. The same values as `--color-paper-900`. */
export const THEME_COLOR: Record<Theme, string> = { light: '#f7f5f1', dark: '#171512' };

/** Runs in the head, ahead of the first paint, so a dark page never flashes light. Anything but a stored "dark" is light. */
export const THEME_SCRIPT = `try{if(localStorage.getItem('${THEME_KEY}')==='dark')document.documentElement.dataset.theme='dark'}catch(e){}`;

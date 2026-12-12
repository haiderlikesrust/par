'use client';

import { useSyncExternalStore } from 'react';
import { ALERT_THRESHOLD_PCT, clampThreshold, type AlertsResponse } from '@app/shared';
import { asSeen, type Note, type Seen } from './alertNotes';
import { KEEPER_URL } from './env';
import { useKeeperQuery } from './keeper';

/* ------------------------------ the Telegram bot ---------------------------- */

/**
 * Whether the keeper's API runs an alerts bot, and which one. An API from
 * before alerts existed has no such address: that reads as "not set up", the
 * same as an API with no bot.
 */
async function getAlerts(): Promise<AlertsResponse | null> {
  const res = await fetch(`${KEEPER_URL}/v1/alerts`, { headers: { accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Keeper API ${res.status} on /v1/alerts`);
  return (await res.json()) as AlertsResponse;
}

export function useAlertsInfo() {
  return useKeeperQuery({
    queryKey: ['keeper', 'alerts'],
    queryFn: getAlerts,
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
}

/* ------------------------- this browser's own alerts ------------------------ */

/** Whether this browser notifies, and how close counts as close. Kept in the browser, for every wallet. */
export interface BrowserAlertPrefs {
  on: boolean;
  thresholdPct: number;
}

const PREFS_KEY = 'mayday.alerts';
const SEEN_PREFIX = 'mayday.alerts.seen.';
const OFF: BrowserAlertPrefs = { on: false, thresholdPct: ALERT_THRESHOLD_PCT };

/** The choices offered for "close", in percent from the liquidation price. */
export const THRESHOLD_CHOICES: readonly number[] = [3, 5, 10];

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    // Storage can be switched off. The alerts then stay off, which is the safe way round.
    return null;
  }
}

function write(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();
let last: { raw: string | null; prefs: BrowserAlertPrefs } | null = null;

/** The stored choice, checked field by field. The same object comes back until the stored text changes. */
function prefsNow(): BrowserAlertPrefs {
  const raw = read(PREFS_KEY);
  if (last && last.raw === raw) return last.prefs;
  let prefs = OFF;
  if (raw) {
    try {
      const v = JSON.parse(raw) as Partial<BrowserAlertPrefs> | null;
      if (v && typeof v === 'object') prefs = { on: v.on === true, thresholdPct: clampThreshold(v.thresholdPct) };
    } catch {
      // Not ours, or damaged: off.
    }
  }
  last = { raw, prefs };
  return prefs;
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  // Another tab of the site changing the choice changes it here too.
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === PREFS_KEY) onChange();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

const tell = (): void => {
  for (const l of listeners) l();
};

export function useBrowserAlertPrefs(): BrowserAlertPrefs {
  return useSyncExternalStore(subscribe, prefsNow, () => OFF);
}

/** False when the browser would not keep the choice: the switch then stays off instead of pretending. */
export function setBrowserAlertPrefs(patch: Partial<BrowserAlertPrefs>): boolean {
  const next = { ...prefsNow(), ...patch };
  const ok = write(PREFS_KEY, JSON.stringify({ on: next.on, thresholdPct: clampThreshold(next.thresholdPct) }));
  tell();
  return ok;
}

export function readSeen(address: string): Seen | null {
  const raw = read(SEEN_PREFIX + address);
  if (!raw) return null;
  try {
    return asSeen(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeSeen(address: string, seen: Seen): void {
  write(SEEN_PREFIX + address, JSON.stringify(seen));
}

/* --------------------------- the browser's permission ----------------------- */

/** `unknown` is the server and the first render; `unsupported` is a browser with no notifications at all. */
export type Permission = 'unknown' | 'unsupported' | 'default' | 'granted' | 'denied';

function permissionNow(): Permission {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function useNotificationPermission(): Permission {
  // The browser has no event for this: `tell` is called after asking, which is the only time it changes here.
  return useSyncExternalStore(subscribe, permissionNow, () => 'unknown');
}

/** Asks the browser, once. Must be called from a click: browsers refuse to ask otherwise. */
export async function askPermission(): Promise<Permission> {
  if (typeof Notification === 'undefined') return 'unsupported';
  try {
    await Notification.requestPermission();
  } catch {
    // An old browser that only takes a callback. What it decided is read below either way.
  }
  tell();
  return permissionNow();
}

/**
 * Shows one notification. False when the browser would not: a phone's browser
 * takes them only from an installed app, and says so by throwing.
 */
export function notify(note: Note): boolean {
  if (permissionNow() !== 'granted') return false;
  try {
    const n = new Notification(note.title, { body: note.body, tag: note.tag, icon: '/apple-icon' });
    n.onclick = () => {
      window.focus();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

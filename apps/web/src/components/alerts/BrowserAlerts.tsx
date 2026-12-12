'use client';

import { useEffect } from 'react';
import { notesFor, sameSeen } from '@/lib/alertNotes';
import { notify, readSeen, useBrowserAlertPrefs, useNotificationPermission, writeSeen } from '@/lib/alerts';
import { useWalletCover } from '@/lib/keeper';
import { useWallet } from '@/lib/wallet';

/**
 * Draws nothing. While the site is open in a tab and the visitor has switched
 * browser alerts on, it watches the connected wallet through the keeper's
 * answer for it and shows a notification for the four things worth one.
 *
 * With alerts off, or no wallet connected, it asks the keeper nothing.
 */
export function BrowserAlerts() {
  const { address } = useWallet();
  const prefs = useBrowserAlertPrefs();
  const permission = useNotificationPermission();
  const watching = prefs.on && permission === 'granted' ? address : undefined;
  const { data } = useWalletCover(watching);

  useEffect(() => {
    // An answer for another wallet can still be in hand for a moment after the wallet is switched.
    if (!watching || !data || data.address !== watching) return;
    // Read at this instant, not kept in memory: another tab of the site may have announced it already.
    const before = readSeen(watching);
    const { seen, notes } = notesFor(data, before, prefs.thresholdPct);
    if (!sameSeen(before, seen)) writeSeen(watching, seen);
    for (const note of notes) notify(note);
  }, [watching, data, prefs.thresholdPct]);

  return null;
}

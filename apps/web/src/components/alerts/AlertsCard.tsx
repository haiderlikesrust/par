'use client';

import { useState, type ReactNode } from 'react';
import { BRAND, telegramLink } from '@app/shared';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/primitives';
import {
  THRESHOLD_CHOICES,
  askPermission,
  notify,
  setBrowserAlertPrefs,
  useAlertsInfo,
  useBrowserAlertPrefs,
  useNotificationPermission,
} from '@/lib/alerts';
import { cx, shortAddr } from '@/lib/format';
import { useWallet } from '@/lib/wallet';

function Row({ title, children, action }: { title: string; children: ReactNode; action: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-4">
      <div className="min-w-0 flex-1 basis-64">
        <div className="text-[13px] font-medium text-chalk-100">{title}</div>
        <div className="mt-1 text-xs leading-relaxed text-chalk-500">{children}</div>
      </div>
      <div className="shrink-0">{action}</div>
    </div>
  );
}

function Switch({ on, disabled, onChange, label }: { on: boolean; disabled?: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={cx(
        'relative h-6 w-11 rounded-full transition-colors disabled:opacity-40',
        on ? 'bg-signal' : 'bg-deep-600',
      )}
    >
      <span
        className={cx(
          'absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-chalk-100 transition-transform duration-200 motion-reduce:transition-none',
          on && 'translate-x-5',
        )}
      />
    </button>
  );
}

/**
 * Alerts for one wallet: a link to the Telegram bot with the wallet already
 * named, and a switch for notifications from this browser.
 */
export function AlertsCard({ address }: { address: string }) {
  const info = useAlertsInfo();
  const prefs = useBrowserAlertPrefs();
  const permission = useNotificationPermission();
  const { address: connected } = useWallet();
  const [problem, setProblem] = useState<string | null>(null);

  const bot = info.data?.telegram?.bot ?? null;
  // The browser's alerts follow the wallet connected to the site, which may not be the one this card is about.
  const own = !!connected && connected === address;
  const on = prefs.on && permission === 'granted';

  const flip = async (want: boolean) => {
    setProblem(null);
    if (!want) {
      setBrowserAlertPrefs({ on: false });
      return;
    }
    const got = permission === 'granted' ? permission : await askPermission();
    if (got !== 'granted') {
      setProblem(
        got === 'denied'
          ? 'Notifications are blocked for this site. Allow them in the browser’s site settings, then switch this on.'
          : got === 'unsupported'
            ? 'This browser cannot show notifications.'
            : 'The browser did not allow notifications.',
      );
      return;
    }
    // A first notification is the proof that this browser shows them at all: a phone's browser often does not.
    const shown = notify({
      tag: 'mayday:on',
      title: `${BRAND.name} alerts are on`,
      body: 'They arrive while the site is open in a tab of this browser.',
    });
    if (!shown) {
      setProblem('This browser does not show notifications from a web page. Telegram alerts work everywhere.');
      return;
    }
    if (!setBrowserAlertPrefs({ on: true })) setProblem('This browser would not keep the setting. Is storage switched off?');
  };

  return (
    <section aria-label="Alerts" className="panel p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-[15px] font-semibold text-chalk-100">Alerts</h3>
        <span className="num text-xs text-chalk-500">{shortAddr(address, 4, 4)}</span>
      </div>
      <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-chalk-400">
        A message when a position of this wallet comes close to its liquidation price, when the pool sends a rescue,
        when the wallet is liquidated, and when a refund is paid.
      </p>

      <div className="mt-4 divide-y divide-deep-700 border-y border-deep-700">
        <Row
          title="Telegram"
          action={
            info.isLoading ? (
              <Skeleton className="h-9 w-44" />
            ) : bot ? (
              <a href={telegramLink(bot, address)} target="_blank" rel="noreferrer" className={buttonClass('primary', 'sm')}>
                Get alerts on Telegram
                <ArrowUpRight size={13} />
              </a>
            ) : (
              <span className="text-xs text-chalk-500">{info.isError ? 'Could not check right now' : 'Not set up yet'}</span>
            )
          }
        >
          {bot ? (
            <>
              Works with the site closed. The link opens the bot with this wallet already named: press Start there. In
              the chat, <span className="num text-chalk-300">/threshold 5</span> sets how close counts as close and{' '}
              <span className="num text-chalk-300">/stop</span> ends it.
            </>
          ) : info.isError ? (
            <>The pool service did not answer. This card retries on its own.</>
          ) : (
            <>Works with the site closed. There is no {BRAND.name} bot to message yet; the browser alerts below work today.</>
          )}
        </Row>

        <Row
          title="This browser"
          action={
            <Switch
              on={on}
              disabled={permission === 'unknown' || permission === 'unsupported' || (!own && !on)}
              onChange={(want) => void flip(want)}
              label="Notifications from this browser"
            />
          }
        >
          {permission === 'unsupported' ? (
            <>This browser cannot show notifications.</>
          ) : !own && !on ? (
            <>Browser notifications follow the wallet connected to this site. Connect this wallet to switch them on.</>
          ) : (
            <>
              Notifications from this site, only while it is open in a tab. They follow the wallet connected here
              {own ? '' : ', which is not the one on this card'}.
            </>
          )}
          {on && (
            <span className="mt-2.5 flex flex-wrap items-center gap-2">
              <span>Close means within</span>
              {THRESHOLD_CHOICES.map((t) => (
                <button
                  key={t}
                  type="button"
                  aria-pressed={prefs.thresholdPct === t}
                  onClick={() => setBrowserAlertPrefs({ thresholdPct: t })}
                  className={cx(
                    'num h-6 rounded-full px-2.5 text-[11px] transition-colors',
                    prefs.thresholdPct === t ? 'bg-deep-700 text-chalk-100' : 'text-chalk-400 hover:text-chalk-100',
                  )}
                >
                  {t}%
                </button>
              ))}
              <span>of the liquidation price.</span>
            </span>
          )}
        </Row>
      </div>

      {problem && (
        <p className="mt-3 text-xs leading-relaxed text-warn" role="alert">
          {problem}
        </p>
      )}
      <p className="mt-3 text-xs leading-relaxed text-chalk-500">
        Alerts are best effort: one can be late or not arrive. They are no reason to stop watching your own positions.
      </p>
    </section>
  );
}

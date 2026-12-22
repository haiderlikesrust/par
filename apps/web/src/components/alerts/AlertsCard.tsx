'use client';

import { useState, type ReactNode } from 'react';
import { BRAND, telegramLink } from '@app/shared';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/primitives';
import { IconBadge, Tile, TileHead } from '@/components/ui/tiles';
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

function BellIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 11.5V7a4 4 0 0 1 8 0v4.5l1 1H3l1-1Z" />
      <path d="M6.5 14a1.5 1.5 0 0 0 3 0" />
    </svg>
  );
}

function PlaneIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m14.5 1.5-13 5.25 5 1.75 1.75 5 6.25-12Z" />
      <path d="m6.5 8.5 3-3" />
    </svg>
  );
}

function ScreenIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="2" />
      <path d="M5.5 14h5M8 11v3" />
    </svg>
  );
}

/** One way to get alerts: what it is, a word on how it works, and the control for it. */
function Channel({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-[18px] bg-paper-800 p-4 ring-1 ring-paper-700/70">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {icon}
          <div className="truncate text-[13.5px] font-semibold text-ink-100">{title}</div>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      <div className="mt-2.5 text-[12.5px] leading-relaxed text-ink-500">{children}</div>
    </div>
  );
}

/** A soft on/off switch. */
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
        'relative h-7 w-12 shrink-0 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-40',
        on ? 'bg-brand' : 'bg-paper-600',
      )}
    >
      <span
        className={cx(
          'absolute top-0.5 left-0.5 h-6 w-6 rounded-full bg-paper-850 dark:bg-ink-100 shadow-[0_1px_3px_rgb(56_44_30/0.25)] transition-transform duration-200 motion-reduce:transition-none',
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
export function AlertsCard({ address, className }: { address: string; className?: string }) {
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
    <Tile as="section" aria-label="Alerts" className={cx('flex flex-col', className)}>
      <TileHead
        title="Alerts"
        sub={<span className="num">{shortAddr(address, 4, 4)}</span>}
        icon={
          <IconBadge tint="butter">
            <BellIcon />
          </IconBadge>
        }
      />
      <p className="mt-3 text-[13px] leading-relaxed text-ink-400">
        A message when a position comes close to liquidation, when the pool sends a rescue, when the wallet is liquidated,
        and when a refund is paid.
      </p>

      <div className="mt-4 space-y-2.5">
        <Channel
          title="Telegram"
          icon={
            <IconBadge tint="sky" size="sm">
              <PlaneIcon size={14} />
            </IconBadge>
          }
        >
          {bot ? (
            <>
              Works with the site closed. The link opens the bot with this wallet already named: press Start there. In
              the chat, <span className="num text-ink-300">/threshold 5</span> sets how close counts as close and{' '}
              <span className="num text-ink-300">/stop</span> ends it.
            </>
          ) : info.isError ? (
            <>The pool service did not answer. This card retries on its own.</>
          ) : (
            <>Works with the site closed. There is no {BRAND.name} bot to message yet; the browser alerts below work today.</>
          )}
          <div className="mt-3">
            {info.isLoading ? (
              <Skeleton className="h-9 w-full rounded-full" />
            ) : bot ? (
              <a href={telegramLink(bot, address)} target="_blank" rel="noreferrer" className={buttonClass('primary', 'sm', true)}>
                Get alerts on Telegram
                <ArrowUpRight size={13} />
              </a>
            ) : (
              <span className="inline-flex h-7 items-center rounded-full bg-paper-750 px-3 text-[12px] font-medium text-ink-400">
                {info.isError ? 'Could not check right now' : 'Not set up yet'}
              </span>
            )}
          </div>
        </Channel>

        <Channel
          title="This browser"
          icon={
            <IconBadge tint="iris" size="sm">
              <ScreenIcon size={14} />
            </IconBadge>
          }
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
            <span className="mt-3 block">
              <span className="block">Close means within this much of the liquidation price:</span>
              <span role="group" aria-label="How close counts as close" className="mt-2 inline-flex rounded-full bg-paper-750 p-1">
                {THRESHOLD_CHOICES.map((t) => {
                  const picked = prefs.thresholdPct === t;
                  return (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={picked}
                      onClick={() => setBrowserAlertPrefs({ thresholdPct: t })}
                      className={cx(
                        'num h-7 min-w-12 rounded-full px-3 text-[12.5px] font-medium transition-colors',
                        picked ? 'bg-raised text-ink-100 shadow-soft' : 'text-ink-500 hover:text-ink-100',
                      )}
                    >
                      {t}%
                    </button>
                  );
                })}
              </span>
            </span>
          )}
        </Channel>
      </div>

      {problem && (
        <p className="mt-3 rounded-[14px] bg-butter px-3.5 py-2.5 text-[12.5px] leading-relaxed text-butter-ink" role="alert">
          {problem}
        </p>
      )}
      <p className="mt-auto pt-4 text-[12px] leading-relaxed text-ink-500">
        Alerts are best effort: one can be late or not arrive. They are no reason to stop watching your own positions.
      </p>
    </Tile>
  );
}

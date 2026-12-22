'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { SearchIcon } from '@/components/ui/icons';
import { TierPill } from '@/components/ui/primitives';
import { cx, shortAddr } from '@/lib/format';
import { useSearch } from '@/lib/keeper';
import { SOLANA_ADDRESS } from '@/lib/wallet';
import { Avatar, profileHref } from './parts';

/**
 * Finds a trader by name or by wallet address. Results open as you type; the
 * arrow keys move through them and Enter opens one. A whole address always
 * opens, whether or not anyone has named it.
 */
export function UserSearch({
  size = 'md',
  autoFocus = false,
  onGo,
  className,
}: {
  size?: 'md' | 'lg';
  autoFocus?: boolean;
  /** Called as a result is opened: a dialog holding the search closes itself here. */
  onGo?: () => void;
  className?: string;
}) {
  const router = useRouter();
  const listId = useId();
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  // What is asked for trails the typing a little, so one name is not ten requests.
  const [asked, setAsked] = useState('');
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => setAsked(text.trim()), 180);
    return () => clearTimeout(t);
  }, [text]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  const typed = text.trim().replace(/^@+/, '');
  const { data, isLoading, isError } = useSearch(asked);
  const hits = typed.length >= 2 && asked.length >= 2 ? (data?.items ?? []) : [];
  const waiting = typed.length >= 2 && (asked !== text.trim() || isLoading);
  const pick = Math.min(at, Math.max(0, hits.length - 1));

  const go = (href: string): void => {
    setOpen(false);
    setText('');
    onGo?.();
    router.push(href);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setAt((i) => (hits.length ? (Math.min(i, hits.length - 1) + 1) % hits.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setAt((i) => (hits.length ? (Math.min(i, hits.length - 1) - 1 + hits.length) % hits.length : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = hits[pick];
      if (hit) go(profileHref(hit.username, hit.address));
      // An address typed whole opens without waiting for an answer.
      else if (SOLANA_ADDRESS.test(typed)) go(profileHref(null, typed));
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  const lg = size === 'lg';
  const showList = open && typed.length >= 2;

  return (
    <div ref={box} className={cx('relative', className)}>
      <div
        className={cx(
          'flex items-center gap-3 rounded-full border border-paper-700 bg-paper-850 text-ink-100 shadow-soft transition-[border-color,box-shadow] focus-within:border-brand/50 focus-within:shadow-[0_0_0_4px_color-mix(in_srgb,var(--color-brand)_14%,transparent)]',
          lg ? 'h-14 px-4 sm:px-5' : 'h-10 px-3.5',
        )}
      >
        <SearchIcon size={lg ? 18 : 15} className="shrink-0 text-ink-400" />
        <input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
            setAt(0);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          placeholder="Search a name or a wallet address"
          aria-label="Search for a trader by name or wallet address"
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          autoFocus={autoFocus}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          maxLength={64}
          className={cx('min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-500', lg ? 'text-[15px] sm:text-[15.5px]' : 'text-[13px]')}
        />
      </div>

      {showList && (
        <div
          id={listId}
          role="listbox"
          className="animate-rise absolute top-full right-0 left-0 z-40 mt-2 overflow-hidden rounded-[20px] border border-paper-700 bg-paper-850 p-1.5 shadow-pop"
        >
          {hits.length > 0 ? (
            hits.map((h, i) => (
              <button
                key={h.address}
                type="button"
                role="option"
                aria-selected={i === pick}
                onPointerEnter={() => setAt(i)}
                onClick={() => go(profileHref(h.username, h.address))}
                className={cx('flex w-full items-center gap-3 rounded-[14px] px-3 py-2.5 text-left', i === pick ? 'bg-sky' : 'hover:bg-paper-750')}
              >
                <Avatar address={h.address} size={30} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className={cx('truncate text-[13px]', h.username ? 'font-medium text-ink-100' : 'num text-ink-200')}>
                      {h.username ?? shortAddr(h.address, 6, 6)}
                    </span>
                    {h.tier && <TierPill tier={h.tier} />}
                  </span>
                  <span className="num block truncate text-[12px] text-ink-500">{h.username ? shortAddr(h.address, 6, 6) : 'No name yet'}</span>
                </span>
              </button>
            ))
          ) : (
            <div className="px-3.5 py-3 text-[13px] text-ink-500">
              {isError ? 'The search did not answer. Try again in a moment.' : waiting ? 'Searching…' : 'Nobody by that name. A whole wallet address always opens.'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

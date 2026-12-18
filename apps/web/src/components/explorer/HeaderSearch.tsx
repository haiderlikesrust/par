'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { SearchIcon } from '@/components/ui/icons';
import { Modal } from '@/components/ui/primitives';
import { cx } from '@/lib/format';
import { UserSearch } from './UserSearch';

/** True when a key press is meant for a field the user is typing in. */
function typing(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));
}

/**
 * The search, one press away on every page. In the top bar it looks like a
 * field you can click; on a phone it is a round button. Either way it opens
 * the same box, and "/" opens it from anywhere.
 */
export function HeaderSearch({ variant = 'icon', className }: { variant?: 'icon' | 'field'; className?: string }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (variant !== 'field') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || typing(e)) return;
      e.preventDefault();
      setOpen(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [variant]);

  return (
    <>
      {variant === 'field' ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Search for a trader"
          className={cx(
            'group flex h-10 w-full max-w-[320px] min-w-0 items-center gap-2.5 rounded-full border border-paper-700/80 bg-paper-850 pr-2 pl-3.5 text-left text-[13.5px] text-ink-500 shadow-soft transition-colors hover:border-paper-600 hover:text-ink-300',
            className,
          )}
        >
          <SearchIcon size={15} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">Search a trader or wallet</span>
          <kbd className="hidden h-6 min-w-6 items-center justify-center rounded-[8px] bg-paper-750 px-1.5 font-sans text-[11.5px] font-medium text-ink-400 lg:inline-flex">
            /
          </kbd>
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Search for a trader"
          title="Search a name or a wallet address"
          className={cx(
            'flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-400 transition-colors hover:bg-paper-750 hover:text-ink-100',
            className,
          )}
        >
          <SearchIcon size={16} />
        </button>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title="Find a trader" width={520}>
        {/* Room below the box for its results, which hang under it. */}
        <div className="min-h-[19rem]">
          <UserSearch size="lg" autoFocus onGo={() => setOpen(false)} />
          <p className="mt-4 text-[13px] leading-relaxed text-ink-500">
            Type a name, or paste a whole wallet address and press Enter.{' '}
            <Link href="/explorer" onClick={() => setOpen(false)} className="text-ink-300 underline decoration-paper-500 underline-offset-4 hover:text-ink-100">
              Open the explorer
            </Link>
          </p>
        </div>
      </Modal>
    </>
  );
}

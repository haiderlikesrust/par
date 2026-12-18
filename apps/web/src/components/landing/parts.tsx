import type { ReactNode } from 'react';
import { cx } from '@/lib/format';

/** A section of the front page: the same width as the header, with room above it. */
export function Band({ id, className, children }: { id?: string; className?: string; children: ReactNode }) {
  return (
    <section id={id} className={cx('mx-auto max-w-[1180px] scroll-mt-24 px-4 pt-20 sm:px-6 sm:pt-28', className)}>
      {children}
    </section>
  );
}

/** A section's heading: a short plain title and a sentence or two under it. */
export function BandHead({
  title,
  children,
  action,
  center,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  center?: boolean;
}) {
  return (
    <div className={cx('reveal mb-8 flex flex-wrap items-end justify-between gap-x-8 gap-y-4 sm:mb-10', center && 'flex-col items-center text-center')}>
      <div className={cx('max-w-2xl', center && 'mx-auto')}>
        <h2 className="text-[28px] leading-[1.15] font-semibold tracking-[-0.03em] text-balance text-ink-100 sm:text-[38px]">{title}</h2>
        {children && <p className="mt-3 text-[15.5px] leading-relaxed text-pretty text-ink-400">{children}</p>}
      </div>
      {action}
    </div>
  );
}

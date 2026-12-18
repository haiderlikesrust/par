import Link from 'next/link';
import { LogoGlyph } from '@/components/brand/Logo';
import { buttonClass } from '@/components/ui/Button';

/** A page that is not there: the mark, and two ways back. */
export default function NotFound() {
  return (
    <main className="flex flex-1 items-center justify-center px-5 py-24">
      <div className="flex max-w-md flex-col items-center text-center">
        <span className="flex h-24 w-24 items-center justify-center rounded-[30px] bg-iris text-brand">
          <LogoGlyph className="animate-float" style={{ width: 52, height: 52 }} />
        </span>
        <h1 className="mt-8 text-[30px] leading-tight font-semibold tracking-[-0.03em] text-ink-100">Nothing here</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-ink-400">
          This page does not exist, or it has moved. Your positions and cover are unaffected.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-2">
          <Link href="/trade" className={buttonClass('primary', 'md')}>
            Go to trading
          </Link>
          <Link href="/" className={buttonClass('secondary', 'md')}>
            Front page
          </Link>
        </div>
      </div>
    </main>
  );
}

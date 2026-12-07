/**
 * What sits behind the title of a page: the faint rings of a radar centred off
 * the top-right corner and a soft warm light, both fading out before the
 * content starts. Behind everything, takes no clicks. The parent must be
 * `relative isolate`.
 */
export function PageBackdrop() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[460px] overflow-hidden">
      <svg
        viewBox="0 0 800 800"
        className="absolute -top-[430px] -right-[260px] h-[860px] w-[860px] text-chalk-400 opacity-[0.07] [mask-image:linear-gradient(to_bottom,black_55%,transparent_96%)]"
        fill="none"
        stroke="currentColor"
      >
        {[200, 300, 399].map((r) => (
          <circle key={r} cx="400" cy="400" r={r} strokeWidth="1" />
        ))}
      </svg>
      <div
        className="absolute -top-56 right-[2%] h-[420px] w-[620px] rounded-full opacity-50 blur-3xl"
        style={{ background: 'radial-gradient(closest-side, rgb(255 90 31 / 0.08), transparent)' }}
      />
    </div>
  );
}

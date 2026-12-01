/**
 * The light behind the title of a page: a faint grid and a lime bloom that
 * fade out before the content starts. Sits behind everything and takes no
 * clicks. The parent must be `relative isolate`.
 */
export function PageBackdrop() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[480px] overflow-hidden">
      <div className="grid-bg absolute inset-0 [mask-image:radial-gradient(ellipse_62%_100%_at_18%_0%,black,transparent)]" />
      <div
        className="absolute -top-52 left-[-6%] h-[440px] w-[660px] rounded-full opacity-55 blur-3xl"
        style={{ background: 'radial-gradient(closest-side, rgb(200 255 46 / 0.13), transparent)' }}
      />
    </div>
  );
}

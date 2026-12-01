import { useEffect, useState } from 'react';
import { cancelRender, continueRender, delayRender, staticFile } from 'remotion';
import { F } from './theme';

/**
 * Local variable fonts (copied from the @fontsource-variable packages into
 * public/fonts). Archivo needs its width axis for the expanded display cut,
 * which is why these are loaded by hand rather than through
 * @remotion/google-fonts.
 */
const FACES: { family: string; file: string; descriptors: FontFaceDescriptors }[] = [
  {
    family: F.display,
    file: 'fonts/archivo-latin-wdth-italic.woff2',
    descriptors: { style: 'italic', weight: '100 900', stretch: '62% 125%' },
  },
  {
    family: F.display,
    file: 'fonts/archivo-latin-wdth-normal.woff2',
    descriptors: { style: 'normal', weight: '100 900', stretch: '62% 125%' },
  },
  {
    family: F.body,
    file: 'fonts/geist-latin-wght-normal.woff2',
    descriptors: { style: 'normal', weight: '100 900' },
  },
  {
    family: F.mono,
    file: 'fonts/geist-mono-latin-wght-normal.woff2',
    descriptors: { style: 'normal', weight: '100 900' },
  },
];

let loading: Promise<void> | null = null;

const loadAll = (): Promise<void> => {
  if (loading) return loading;
  loading = Promise.all(
    FACES.map(async ({ family, file, descriptors }) => {
      const face = new FontFace(family, `url('${staticFile(file)}') format('woff2')`, descriptors);
      await face.load();
      document.fonts.add(face);
    }),
  ).then(async () => {
    await document.fonts.ready;
  });
  return loading;
};

/**
 * Blocks rendering until every brand font is ready, so no frame is ever
 * captured with a fallback face. Returns true once they are loaded.
 */
export const useBrandFonts = (): boolean => {
  const [ready, setReady] = useState(false);
  const [handle] = useState(() => delayRender('Loading Parry brand fonts'));

  useEffect(() => {
    let cancelled = false;
    loadAll()
      .then(() => {
        if (cancelled) return;
        setReady(true);
        continueRender(handle);
      })
      .catch((err) => cancelRender(err));
    return () => {
      cancelled = true;
    };
  }, [handle]);

  return ready;
};

# Parry promo

A promo film for Parry, just under 28 seconds (832 frames), built with [Remotion](https://www.remotion.dev) 4 (React, TypeScript, SVG). 1920×1080, 30 fps, silent.

This folder is a standalone project. It is not part of the repo's pnpm workspace: use **npm** here.

```
cd promo
npm install
```

## Preview

```
npm run studio
```

Opens Remotion Studio in the browser with the `ParryPromo` composition. Scrub the timeline or press space to play. Stop it with `Ctrl+C` when you are done.

## Render

```
npm run render
```

Writes `out/parry-promo.mp4` (H.264, CRF 17, yuv420p, BT.709, no audio track). It takes about a minute. Encoding settings are in `remotion.config.ts`.

To look at single frames without rendering the whole film:

```
npm run stills -- 0 126 200 320 480 640 820      # half-size JPEGs in out/stills/
npm run stills -- --scale=1 --png 820            # one full-size PNG
npm run stills -- --range=120:140:2              # every 2nd frame from 120 to 140
```

`npm run typecheck` runs TypeScript over the project.

## Where to change things

| What | File |
| --- | --- |
| Every word on screen, and the mock position's numbers | `src/copy.ts` |
| Colours, font families, type styles | `src/theme.ts` |
| Timing of every beat (frames at 30 fps), total length | `src/timing.ts` |
| Fonts (local variable fonts in `public/fonts/`) | `src/fonts.ts` |
| The price line's shape and the chart camera | `src/world/price.ts` |
| The stage layout and the camera that pulls out and pushes in | `src/stage.ts` |

Change a colour in `theme.ts` and it changes everywhere. Move a beat in `timing.ts` and the scenes that depend on it follow; `DURATION` is the film's length in frames.

## How it is built

The film is one space and one camera, not a sequence of cards.

1. **The fall** (`src/world/ChartWorld.tsx`): the price line falls through a gridded world toward the dashed liquidation line. The camera chases the head of the line. It meets the lime Parry line and is turned away, and the mark resolves out of that geometry (`src/scenes/MarkLayer.tsx`), then flies to the corner as the logo bug.
2. **The headline** (`src/scenes/Headline.tsx`) lands word by word on springs.
3. **Pull out**: the chart turns out to be the pane of a trading terminal (`src/scenes/Terminal.tsx`), drawn as real markup with a live order book and position row. The chart world keeps playing inside it.
4. **Pull out again**: the terminal is one end of the money flow (`src/scenes/Flow.tsx`): fees leave the coin, fill the pool, and split 70 / 30 into margin top-ups and the refund queue.
5. **Push in** on the coin (`src/scenes/Coin.tsx`).
6. **End card** (`src/scenes/EndCard.tsx`): the coin tips into the lime line, the price line hits it one last time, and that becomes the lockup.

`src/Promo.tsx` puts the layers together. Everything is a pure function of the frame number: there is no randomness that changes between renders.

## Assets

- `public/fonts/`: Archivo (with its width axis, for the expanded display cut), Geist and Geist Mono, copied from the `@fontsource-variable/*` packages. Rendering waits for them to load.
- `public/hf/coin-turn.mp4`: a short generated clip of the coin turning on black, composited with a `lighten` blend. `public/hf/haze-a.png`, `haze-b.png`: generated haze plates screened over the backgrounds.
- `public/brand/coin-a.png`, `coin-b.png`: the two coin renders the clip was made from (kept for reference; the film uses the clip).

## Copy rules

On-screen copy only says what the product says. Figures inside the terminal and the refund queue are illustrative and are labelled "Example". If you edit `src/copy.ts`, do not add guarantees, yields, token price talk, user counts or testimonials.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CandleFeed,
  FIRST_PAGE,
  OLDER_PAGE,
  POLL_BARS,
  RETRY_MS,
  SILENCE_MS,
  WATCH_MS,
  type FeedChange,
  type FeedDeps,
  type FeedSnapshot,
  type HistoryQuery,
} from '../src/components/trade/chart/feed';
import { intervalOf } from '../src/components/trade/chart/types';

const STEP = 60;
/** The start of a minute, in seconds. */
const T0 = 1_700_000_040;
const SPEC = intervalOf('1m');
const SYMBOL = 'PERP_BTC_USDC';

/**
 * A stand-in for Orderly's history endpoint: it holds one candle a minute
 * from `oldest` up to the minute the clock is in, and answers the way the
 * real one does (the newest `countback` candles at or before `to`, or
 * `no_data`).
 */
function exchange(oldest: number) {
  return (q: HistoryQuery): unknown => {
    const newest = Math.floor(Date.now() / 1000 / STEP) * STEP;
    const end = Math.floor(Math.min(q.to, newest) / STEP) * STEP;
    const t: number[] = [];
    for (let at = end; at >= oldest && t.length < q.countback; at -= STEP) t.unshift(at);
    if (t.length === 0) return { s: 'no_data', t: [], o: [], h: [], l: [], c: [], v: [] };
    const price = t.map((at) => 100 + (at - oldest) / STEP);
    return { s: 'ok', t, o: price, h: price.map((p) => p + 1), l: price.map((p) => p - 1), c: price, v: t.map(() => 2) };
  };
}

function setup(answer: (q: HistoryQuery) => unknown | Promise<unknown>) {
  const queries: HistoryQuery[] = [];
  const topics: string[] = [];
  const events: { change: FeedChange; snap: FeedSnapshot }[] = [];
  const state = { visible: true, unsubscribed: 0 };
  let onLive: ((m: unknown) => void) | null = null;
  const onShown = new Set<() => void>();
  const deps: FeedDeps = {
    history: (q) => {
      queries.push(q);
      return Promise.resolve().then(() => answer(q));
    },
    subscribe: (topic, onMessage) => {
      topics.push(topic);
      onLive = onMessage;
      return () => {
        state.unsubscribed++;
        onLive = null;
      };
    },
    now: () => Date.now(),
    visible: () => state.visible,
    onVisibility: (cb) => {
      onShown.add(cb);
      return () => onShown.delete(cb);
    },
  };
  const feed = new CandleFeed(SYMBOL, SPEC, deps, (snap, change) => events.push({ change, snap }));
  return {
    feed,
    queries,
    topics,
    events,
    state,
    last: () => events[events.length - 1]!,
    live: (startSeconds: number, close: number) =>
      onLive?.({ open: close, close, high: close + 1, low: close - 1, volume: 1, startTime: startSeconds * 1000 }),
    show: (visible: boolean) => {
      state.visible = visible;
      for (const cb of onShown) cb();
    },
    settle: () => vi.advanceTimersByTimeAsync(0),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  // Ten seconds into the minute that starts at T0.
  vi.setSystemTime((T0 + 10) * 1000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('first page', () => {
  it('loads the newest candles, then listens to the stream for this size', async () => {
    const h = setup(exchange(T0 - STEP * 5000));
    h.feed.start();
    await h.settle();

    expect(h.queries).toHaveLength(1);
    expect(h.queries[0]).toMatchObject({ symbol: SYMBOL, resolution: '1', to: T0 + 10, countback: FIRST_PAGE });
    expect(h.events).toHaveLength(1);
    expect(h.last().change).toBe('reset');
    expect(h.last().snap.status).toBe('ready');
    expect(h.last().snap.bars).toHaveLength(FIRST_PAGE);
    expect(h.last().snap.bars[FIRST_PAGE - 1]!.t).toBe(T0);
    expect(h.topics).toEqual([`${SYMBOL}@kline_1m`]);
    h.feed.stop();
  });

  it('says "empty" when the market has no candles at this size, and comes alive with the first one', async () => {
    const h = setup(() => ({ s: 'no_data', t: [], o: [], h: [], l: [], c: [], v: [] }));
    h.feed.start();
    await h.settle();
    expect(h.last().snap.status).toBe('empty');
    expect(h.last().snap.bars).toHaveLength(0);
    expect(h.topics).toHaveLength(1);

    h.live(T0, 50);
    expect(h.last().change).toBe('reset');
    expect(h.last().snap.status).toBe('ready');
    expect(h.last().snap.bars.map((b) => [b.t, b.c])).toEqual([[T0, 50]]);
    h.feed.stop();
  });

  it('says "error" when the request fails, does not listen, and can be tried again', async () => {
    let fail = true;
    const answer = exchange(T0 - STEP * 100);
    const h = setup((q) => {
      if (fail) throw new Error('offline');
      return answer(q);
    });
    h.feed.start();
    await h.settle();
    expect(h.last().snap.status).toBe('error');
    expect(h.topics).toHaveLength(0);

    fail = false;
    h.feed.retry();
    expect(h.last().snap.status).toBe('loading');
    await h.settle();
    expect(h.last().snap.status).toBe('ready');
    expect(h.last().snap.bars).toHaveLength(101);
    expect(h.topics).toHaveLength(1);
    h.feed.stop();
  });
});

describe('live candles', () => {
  it('moves the last candle, then adds the next one, as tail changes', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    const n = h.last().snap.bars.length;

    h.live(T0, 777);
    expect(h.last().change).toBe('tail');
    expect(h.last().snap.firstChanged).toBe(n - 1);
    expect(h.last().snap.bars).toHaveLength(n);
    expect(h.last().snap.bars[n - 1]!.c).toBe(777);

    h.live(T0 + STEP, 778);
    expect(h.last().change).toBe('tail');
    expect(h.last().snap.firstChanged).toBe(n);
    expect(h.last().snap.bars).toHaveLength(n + 1);
    expect(h.queries).toHaveLength(1);
    h.feed.stop();
  });

  it('says nothing when the stream repeats what is already there, and ignores stale candles', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    h.live(T0, 500);
    const count = h.events.length;
    h.live(T0, 500);
    h.live(T0 - STEP * 10, 1);
    expect(h.events).toHaveLength(count);
    h.feed.stop();
  });

  it('fetches what it missed when a candle arrives beyond a gap', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    const n = h.last().snap.bars.length;

    // Five minutes pass with no messages (a sleeping tab), then the stream resumes.
    vi.setSystemTime((T0 + STEP * 5 + 10) * 1000);
    h.live(T0 + STEP * 5, 900);
    expect(h.last().snap.bars).toHaveLength(n + 1);
    await h.settle();

    expect(h.queries).toHaveLength(2);
    // Counted from the last candle held before the gap (T0): 310 seconds is into the sixth minute, plus one.
    expect(h.queries[1]).toMatchObject({ to: T0 + STEP * 5 + 10, countback: 7 });
    h.feed.stop();
  });
});

describe('gap filling', () => {
  it('sizes the request to what is missing and reports a full change when it lands in the middle', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    const n = h.last().snap.bars.length;

    vi.setSystemTime((T0 + STEP * 5 + 10) * 1000);
    h.live(T0 + STEP * 5, 900);
    await h.settle();

    const bars = h.last().snap.bars;
    expect(bars).toHaveLength(n + 5);
    // No holes: one candle a minute up to the newest.
    for (let i = 1; i < bars.length; i++) expect(bars[i]!.t - bars[i - 1]!.t).toBe(STEP);
    expect(h.last().change).toBe('full');
    h.feed.stop();
  });
});

describe('older pages', () => {
  it('asks for the page before the oldest candle and puts it in front', async () => {
    const h = setup(exchange(T0 - STEP * 5000));
    h.feed.start();
    await h.settle();
    const oldest = h.last().snap.bars[0]!.t;

    h.feed.loadOlder();
    expect(h.last().change).toBe('status');
    expect(h.last().snap.loadingOlder).toBe(true);
    await h.settle();

    expect(h.queries).toHaveLength(2);
    expect(h.queries[1]).toMatchObject({ to: oldest - 1, countback: OLDER_PAGE });
    expect(h.last().change).toBe('prepend');
    expect(h.last().snap.prepended).toBe(OLDER_PAGE);
    expect(h.last().snap.loadingOlder).toBe(false);
    expect(h.last().snap.bars).toHaveLength(FIRST_PAGE + OLDER_PAGE);
    expect(h.last().snap.bars[0]!.t).toBe(oldest - STEP * OLDER_PAGE);
    h.feed.stop();
  });

  it('sends one request at a time however often it is asked', async () => {
    const h = setup(exchange(T0 - STEP * 5000));
    h.feed.start();
    await h.settle();

    h.feed.loadOlder();
    h.feed.loadOlder();
    h.feed.loadOlder();
    expect(h.queries).toHaveLength(2);
    await h.settle();
    expect(h.queries).toHaveLength(2);
    h.feed.stop();
  });

  it('stops for good when the endpoint has nothing older', async () => {
    // 700 candles exist in all: one first page of 600, then a short page of 100, then nothing.
    const h = setup(exchange(T0 - STEP * 699));
    h.feed.start();
    await h.settle();

    h.feed.loadOlder();
    await h.settle();
    expect(h.last().snap.bars).toHaveLength(700);
    expect(h.last().snap.exhausted).toBe(false);

    h.feed.loadOlder();
    await h.settle();
    expect(h.queries).toHaveLength(3);
    expect(h.last().change).toBe('status');
    expect(h.last().snap.exhausted).toBe(true);
    expect(h.last().snap.bars).toHaveLength(700);

    h.feed.loadOlder();
    h.feed.loadOlder();
    await h.settle();
    expect(h.queries).toHaveLength(3);
    h.feed.stop();
  });

  it('leaves the endpoint alone for a while after a page fails', async () => {
    let fail = false;
    const answer = exchange(T0 - STEP * 5000);
    const h = setup((q) => {
      if (fail) throw new Error('offline');
      return answer(q);
    });
    h.feed.start();
    await h.settle();

    fail = true;
    h.feed.loadOlder();
    await h.settle();
    expect(h.queries).toHaveLength(2);
    expect(h.last().snap.loadingOlder).toBe(false);
    expect(h.last().snap.exhausted).toBe(false);

    h.feed.loadOlder();
    await h.settle();
    expect(h.queries).toHaveLength(2);

    fail = false;
    // Keep the stream talking so the wait does not start a poll.
    vi.setSystemTime(Date.now() + RETRY_MS + 1);
    h.live(T0, 5);
    h.feed.loadOlder();
    await h.settle();
    expect(h.queries).toHaveLength(3);
    expect(h.last().change).toBe('prepend');
    h.feed.stop();
  });
});

describe('when the stream goes quiet', () => {
  it('re-reads the last few candles every few seconds while the tab is on screen', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    expect(h.queries).toHaveLength(1);

    // Still within the allowance: nothing is asked.
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1000);
    expect(h.queries).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(WATCH_MS + 1000);
    expect(h.queries).toHaveLength(2);
    expect(h.queries[1]!.countback).toBe(POLL_BARS);
    expect(h.last().snap.source).toBe('poll');

    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(h.queries).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(h.queries).toHaveLength(4);
    h.feed.stop();
  });

  it('picks up a new candle from the polled history', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    const n = h.last().snap.bars.length;

    // Past the end of the minute: the endpoint now has one more candle.
    await vi.advanceTimersByTimeAsync(STEP * 1000);
    expect(h.last().snap.bars).toHaveLength(n + 1);
    expect(h.last().snap.bars[n]!.t).toBe(T0 + STEP);
    h.feed.stop();
  });

  it('does not poll while the tab is hidden, and catches up when it is shown again', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    const n = h.last().snap.bars.length;

    h.show(false);
    await vi.advanceTimersByTimeAsync(STEP * 3 * 1000);
    expect(h.queries).toHaveLength(1);

    h.show(true);
    await h.settle();
    expect(h.queries).toHaveLength(2);
    expect(h.last().snap.bars).toHaveLength(n + 3);
    h.feed.stop();
  });

  it('goes back to the stream as soon as it speaks', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    await vi.advanceTimersByTimeAsync(SILENCE_MS + WATCH_MS);
    expect(h.last().snap.source).toBe('poll');
    const asked = h.queries.length;

    h.live(T0, 321);
    expect(h.events.some((e) => e.change === 'status' && e.snap.source === 'stream')).toBe(true);
    expect(h.last().snap.source).toBe('stream');
    await vi.advanceTimersByTimeAsync(WATCH_MS * 3);
    expect(h.queries).toHaveLength(asked);
    h.feed.stop();
  });
});

describe('stop', () => {
  it('unsubscribes, cancels requests, and goes silent', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    await h.settle();
    const signal = h.queries[0]!.signal;
    const count = h.events.length;

    h.feed.stop();
    expect(h.state.unsubscribed).toBe(1);
    expect(signal.aborted).toBe(true);

    h.feed.loadOlder();
    await vi.advanceTimersByTimeAsync(SILENCE_MS * 3);
    expect(h.queries).toHaveLength(1);
    expect(h.events).toHaveLength(count);
  });

  it('drops an answer that arrives after it was stopped', async () => {
    const h = setup(exchange(T0 - STEP * 50));
    h.feed.start();
    h.feed.stop();
    await h.settle();
    expect(h.events).toHaveLength(0);
    expect(h.topics).toHaveLength(0);
  });
});

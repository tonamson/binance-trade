// Buy-timing signals from Binance candles: aggressive buy/sell pressure, CVD divergence, support zones,
// breakouts. Pure: no DOM, no network. Reasons are codes + numbers; ui.js turns them into text.
//
// Candle shape: { openTime, closeTime, open, high, low, close, volume, quoteVolume, takerBuyQuote }.
// Only closed candles should be passed in, so a signal does not flip inside an unfinished candle.

export const WEIGHTS = {
  'bull-div': 2,
  'failed-breakdown': 2,
  'near-support': 1,
  buyers: 1,
  'selling-weaker': 1,
  'trend-up': 1,
  breakout: 1,
  'bear-div': -2,
  breakdown: -2,
  sellers: -1,
  'selling-stronger': -1,
  'failed-breakout': -1,
  'trend-down': -1,
  'btc-weak': 0,
};

const BUY_AT = 3; // score needed for "buy"
const WAIT_AT = -2; // score at or below which the verdict is "wait"

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const strength = (z) => z.touches + (z.heavy ? 1 : 0);

/** Share of quote volume that was aggressive buying, last `n` candles vs the `n` before. */
export function buyPressure(candles, n = 6) {
  if (candles.length < n) return null;
  const share = (cs) => {
    const vol = sum(cs.map((c) => c.quoteVolume));
    return vol > 0 ? sum(cs.map((c) => c.takerBuyQuote)) / vol : null;
  };
  const buyShare = share(candles.slice(-n));
  if (buyShare == null) return null;
  return { buyShare, prevBuyShare: candles.length >= 2 * n ? share(candles.slice(-2 * n, -n)) : null };
}

/** Cumulative volume delta in quote currency: aggressive buys minus aggressive sells. */
export function cvdSeries(candles) {
  let acc = 0;
  return candles.map((c) => (acc += 2 * c.takerBuyQuote - c.quoteVolume));
}

/**
 * Local swing lows/highs. Strictly beyond the `left` candles, at least as extreme as the `right` ones,
 * so a flat bottom counts once.
 */
export function pivots(candles, { left = 3, right = 2 } = {}) {
  const lows = [];
  const highs = [];
  for (let i = left; i < candles.length - right; i++) {
    const { low, high } = candles[i];
    let isLow = true;
    let isHigh = true;
    for (let j = i - left; j < i; j++) {
      if (candles[j].low <= low) isLow = false;
      if (candles[j].high >= high) isHigh = false;
    }
    for (let j = i + 1; j <= i + right; j++) {
      if (candles[j].low < low) isLow = false;
      if (candles[j].high > high) isHigh = false;
    }
    if (isLow) lows.push(i);
    if (isHigh) highs.push(i);
  }
  return { lows, highs };
}

/**
 * Bullish: price makes a lower low but CVD a higher low (sellers are running out).
 * Bearish: price makes a higher high but CVD a lower high (buyers are running out, a drop may follow).
 * Only the last two swings count, and the latest one must be recent.
 */
export function cvdDivergence(candles, { lookback = 90, recent = 12, minGap = 5 } = {}) {
  const cs = candles.slice(-lookback);
  const cvd = cvdSeries(cs);
  const { lows, highs } = pivots(cs);
  const lastIndex = cs.length - 1;
  const found = [];

  const check = (idx, kind) => {
    if (idx.length < 2) return;
    const a = idx.at(-2);
    const b = idx.at(-1);
    if (b - a < minGap || lastIndex - b > recent) return;
    if (kind === 'bullish' && cs[b].low < cs[a].low && cvd[b] > cvd[a]) {
      found.push({ kind, at: b, fromPrice: cs[a].low, toPrice: cs[b].low });
    }
    if (kind === 'bearish' && cs[b].high > cs[a].high && cvd[b] < cvd[a]) {
      found.push({ kind, at: b, fromPrice: cs[a].high, toPrice: cs[b].high });
    }
  };
  check(lows, 'bullish');
  check(highs, 'bearish');
  if (found.length === 0) return null;
  const { at, ...latest } = found.sort((x, y) => y.at - x.at)[0];
  return latest;
}

function clusterLevels(prices, tolerance) {
  const clusters = [];
  for (const p of [...prices].sort((a, b) => a - b)) {
    const last = clusters.at(-1);
    const mean = last && sum(last) / last.length;
    if (last && (p - mean) / mean <= tolerance) last.push(p);
    else clusters.push([p]);
  }
  return clusters.map((c) => ({ low: c[0], high: c.at(-1), mid: (c[0] + c.at(-1)) / 2, touches: c.length }));
}

/** Price ranges where much more volume traded than average (a crude volume profile). */
function volumeNodes(candles, { bins = 48, ratio = 1.5 } = {}) {
  if (candles.length === 0) return [];
  const lo = Math.min(...candles.map((c) => c.low));
  const hi = Math.max(...candles.map((c) => c.high));
  if (!(hi > lo)) return [];
  const width = (hi - lo) / bins;
  const vol = new Array(bins).fill(0);
  const binOf = (p) => Math.min(bins - 1, Math.max(0, Math.floor((p - lo) / width)));
  for (const c of candles) {
    const span = c.high - c.low;
    if (!(span > 0)) {
      vol[binOf(c.low)] += c.quoteVolume;
      continue;
    }
    for (let b = binOf(c.low); b <= binOf(c.high); b++) {
      const overlap = Math.min(c.high, lo + (b + 1) * width) - Math.max(c.low, lo + b * width);
      if (overlap > 0) vol[b] += (c.quoteVolume * overlap) / span;
    }
  }
  const mean = sum(vol) / bins;
  const nodes = [];
  let start = -1;
  for (let b = 0; b <= bins; b++) {
    const heavy = b < bins && vol[b] >= ratio * mean;
    if (heavy && start < 0) start = b;
    if (!heavy && start >= 0) {
      nodes.push({ low: lo + start * width, high: lo + b * width });
      start = -1;
    }
  }
  return nodes;
}

/**
 * Support zones from daily swing lows (clustered within `tolerance`) plus high-volume price ranges.
 * @returns [{ low, high, mid, touches, heavy }] sorted from the highest price down
 */
export function supportZones(daily, { tolerance = 0.02, volumeLookback = 180 } = {}) {
  const { lows } = pivots(daily, { left: 3, right: 3 });
  const zones = clusterLevels(lows.map((i) => daily[i].low), tolerance).map((z) => ({ ...z, heavy: false }));
  for (const node of volumeNodes(daily.slice(-volumeLookback))) {
    const overlapping = zones.filter((z) => node.low <= z.high * 1.01 && node.high >= z.low * 0.99);
    for (const z of overlapping) z.heavy = true;
    if (overlapping.length === 0) {
      zones.push({ low: node.low, high: node.high, mid: (node.low + node.high) / 2, touches: 0, heavy: true });
    }
  }
  return zones.sort((a, b) => b.mid - a.mid);
}

/** Resistance zones from daily swing highs. */
export function resistanceZones(daily, { tolerance = 0.02 } = {}) {
  const { highs } = pivots(daily, { left: 3, right: 3 });
  return clusterLevels(highs.map((i) => daily[i].high), tolerance)
    .map((z) => ({ ...z, heavy: false }))
    .sort((a, b) => b.mid - a.mid);
}

/**
 * Did a recent closed candle break a zone, and did price stay beyond it?
 * A break below support that is reclaimed is a failed breakdown (sellers failed); one above resistance
 * that falls back is a failed breakout (buyers failed). The most recent break wins.
 */
export function breakoutEvent(candles, supports, resistances, { window = 6, buffer = 0.002 } = {}) {
  if (candles.length < window + 1) return null;
  const closes = candles.slice(-(window + 1)).map((c) => c.close);
  const ref = closes[0];
  const win = closes.slice(1);
  const last = win.at(-1);
  let best = null;
  const consider = (at, kind, level) => {
    if (at >= 0 && (best == null || at > best.at)) best = { at, kind, level };
  };
  for (const z of supports) {
    if (ref < z.low) continue;
    const at = win.findIndex((c) => c < z.low * (1 - buffer));
    consider(at, last >= z.low ? 'failed-breakdown' : 'breakdown', z.low);
  }
  for (const z of resistances) {
    if (ref > z.high) continue;
    const at = win.findIndex((c) => c > z.high * (1 + buffer));
    consider(at, last <= z.high ? 'failed-breakout' : 'breakout', z.high);
  }
  return best && { kind: best.kind, level: best.level };
}

/** Daily trend from the 50-day average and its slope over 10 days. */
export function dailyTrend(daily) {
  if (daily.length < 60) return null;
  const closes = daily.map((c) => c.close);
  const sma = (end) => sum(closes.slice(end - 50, end)) / 50;
  const now = sma(closes.length);
  const slope = now - sma(closes.length - 10);
  const close = closes.at(-1);
  if (close < now && slope < 0) return 'down';
  if (close > now && slope > 0) return 'up';
  return null;
}

/** Score the reasons and pick a verdict: 'buy' (Có thể DCA), 'watch' (Theo dõi) or 'wait' (Chờ). */
export function decide(reasons, { btcVerdict = null, isBtc = false } = {}) {
  const out = reasons.map((r) => {
    const w = WEIGHTS[r.code] ?? 0;
    return { ...r, tone: w > 0 ? 'bull' : w < 0 ? 'bear' : 'neutral' };
  });
  const score = sum(out.map((r) => WEIGHTS[r.code] ?? 0));
  const brokeDown = out.some((r) => r.code === 'breakdown');
  let verdict = score >= BUY_AT && !brokeDown ? 'buy' : score <= WAIT_AT ? 'wait' : 'watch';
  // Altcoins tend to follow BTC down, so a weak BTC caps them at "watch".
  if (!isBtc && btcVerdict === 'wait') {
    out.push({ code: 'btc-weak', tone: 'bear' });
    if (verdict === 'buy') verdict = 'watch';
  }
  return { verdict, score, reasons: out };
}

/**
 * @param h4  closed 4h candles, oldest first (≥ 40)
 * @param d1  closed daily candles, oldest first (≥ 30; trend needs 60)
 * @param btcVerdict BTC's own verdict, for altcoin context
 */
export function analyze({ h4, d1, btcVerdict = null, isBtc = false }) {
  const price = h4.at(-1)?.close ?? null;
  if (h4.length < 40 || d1.length < 30) {
    return {
      verdict: null, score: 0, reasons: [{ code: 'not-enough-data', tone: 'neutral' }],
      price, pressure: null, ladder: [], candleTime: h4.at(-1)?.closeTime ?? null,
    };
  }

  const supports = supportZones(d1).filter((z) => strength(z) >= 2);
  const resistances = resistanceZones(d1).filter((z) => z.touches >= 2);
  const reasons = [];

  const event = breakoutEvent(h4, supports, resistances);
  if (event) reasons.push({ code: event.kind, level: event.level });

  const div = cvdDivergence(h4);
  if (div) reasons.push({ code: div.kind === 'bullish' ? 'bull-div' : 'bear-div', fromPrice: div.fromPrice, toPrice: div.toPrice });

  const zone = event?.kind === 'breakdown' ? null : supports.find((z) => price >= z.low * 0.995 && price <= z.high * 1.02);
  if (zone) reasons.push({ code: 'near-support', level: zone.mid, touches: zone.touches, heavy: zone.heavy });

  const pressure = buyPressure(h4);
  if (pressure) {
    const { buyShare, prevBuyShare } = pressure;
    if (buyShare >= 0.53) reasons.push({ code: 'buyers', buyShare });
    if (buyShare <= 0.47) reasons.push({ code: 'sellers', buyShare });
    if (prevBuyShare != null) {
      const change = buyShare - prevBuyShare;
      const sell = { from: 1 - prevBuyShare, to: 1 - buyShare };
      if (prevBuyShare <= 0.5 && change >= 0.03) reasons.push({ code: 'selling-weaker', ...sell });
      if (buyShare <= 0.5 && change <= -0.03) reasons.push({ code: 'selling-stronger', ...sell });
    }
  }

  const trend = dailyTrend(d1);
  if (trend) reasons.push({ code: trend === 'up' ? 'trend-up' : 'trend-down' });

  const ladder = supports
    .filter((z) => z.mid < price * 0.98 && z.mid > price * 0.6)
    .sort((a, b) => strength(b) - strength(a) || b.mid - a.mid)
    .slice(0, 4)
    .sort((a, b) => b.mid - a.mid);

  return { ...decide(reasons, { btcVerdict, isBtc }), price, pressure, ladder, candleTime: h4.at(-1).closeTime };
}

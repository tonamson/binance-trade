import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buyPressure, cvdSeries, pivots, cvdDivergence, supportZones, breakoutEvent, dailyTrend, decide, analyze,
} from '../extension/signals.js';

const H4 = 4 * 3600_000;
const DAY = 24 * 3600_000;

/** One candle per close; open = previous close, wicks 0.1% beyond the body. buy = share of aggressive buy volume. */
function series(closes, { buy = 0.5, v = 1000, step = H4 } = {}) {
  const buys = Array.isArray(buy) ? buy : closes.map(() => buy);
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    return {
      openTime: i * step, closeTime: (i + 1) * step - 1,
      open: o, high: Math.max(o, c) * 1.001, low: Math.min(o, c) * 0.999, close: c,
      volume: v / c, quoteVolume: v, takerBuyQuote: v * buys[i],
    };
  });
}

/** Linear path through the points with `steps` candles per leg. */
function path(points, steps = 5) {
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    for (let s = 1; s <= steps; s++) out.push(points[i - 1] + ((points[i] - points[i - 1]) * s) / steps);
  }
  return out;
}

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

// Price makes a lower low (100 → 95) while selling on the second leg is much lighter.
const BULL_DIV = {
  closes: [120, 117.5, 115, 112.5, 110, 107.5, 105, 102.5, 100, 102, 104, 106, 108, 110, 108, 105.5, 103, 100.5, 98, 96.5, 95, 97, 99],
  buy: [...Array(9).fill(0.3), ...Array(5).fill(0.55), ...Array(7).fill(0.48), 0.55, 0.55],
};
// Price makes a higher high (100 → 105) while buying on the second leg is much lighter.
const BEAR_DIV = {
  closes: [80, 82.5, 85, 87.5, 90, 92.5, 95, 97.5, 100, 98, 96, 94, 92, 90, 92, 94.5, 97, 99.5, 102, 103.5, 105, 103, 101],
  buy: [...Array(9).fill(0.7), ...Array(5).fill(0.45), ...Array(7).fill(0.52), 0.45, 0.45],
};

test('buyPressure: tỷ lệ mua chủ động 6 nến gần nhất so với 6 nến trước đó', () => {
  const candles = series(Array(12).fill(100), { buy: [...Array(6).fill(0.45), ...Array(6).fill(0.4)] });
  const p = buyPressure(candles);
  assert.ok(near(p.buyShare, 0.4));
  assert.ok(near(p.prevBuyShare, 0.45));
});

test('buyPressure: thiếu dữ liệu thì không có số so sánh', () => {
  const p = buyPressure(series(Array(8).fill(100), { buy: 0.6 }));
  assert.ok(near(p.buyShare, 0.6));
  assert.equal(p.prevBuyShare, null);
  assert.equal(buyPressure(series([100, 101])), null);
});

test('cvdSeries cộng dồn chênh lệch mua chủ động trừ bán chủ động', () => {
  const cvd = cvdSeries(series([1, 1, 1], { buy: [0.6, 0.6, 0.3], v: 100 }));
  assert.deepEqual(cvd.map((x) => Math.round(x)), [20, 40, 0]);
});

test('pivots tìm đáy và đỉnh cục bộ, không đếm trùng đáy bằng nhau', () => {
  const { lows, highs } = pivots(series(BULL_DIV.closes));
  assert.deepEqual(lows, [8, 20]);
  assert.deepEqual(highs, [13]);
});

test('cvdDivergence phát hiện phân kỳ tăng: giá đáy thấp hơn, CVD đáy cao hơn', () => {
  const d = cvdDivergence(series(BULL_DIV.closes, { buy: BULL_DIV.buy }));
  assert.equal(d.kind, 'bullish');
  assert.ok(d.toPrice < d.fromPrice);
});

test('cvdDivergence phát hiện phân kỳ giảm: giá đỉnh cao hơn, CVD đỉnh thấp hơn', () => {
  const d = cvdDivergence(series(BEAR_DIV.closes, { buy: BEAR_DIV.buy }));
  assert.equal(d.kind, 'bearish');
  assert.ok(d.toPrice > d.fromPrice);
});

test('cvdDivergence bỏ qua khi CVD xác nhận xu hướng giá', () => {
  // Same lower low, but the second leg sells even harder.
  const buy = [...Array(9).fill(0.45), ...Array(5).fill(0.55), ...Array(7).fill(0.2), 0.55, 0.55];
  assert.equal(cvdDivergence(series(BULL_DIV.closes, { buy })), null);
});

test('cvdDivergence bỏ qua phân kỳ đã cũ', () => {
  const stale = [...BULL_DIV.closes, ...path([99, 112], 20).slice(1)];
  const buy = [...BULL_DIV.buy, ...Array(20).fill(0.5)];
  assert.equal(cvdDivergence(series(stale, { buy })), null);
});

test('supportZones gom các đáy ngày gần nhau thành một vùng và đếm số lần chạm', () => {
  const daily = series(path([130, 100, 125, 101, 128, 100.5, 120, 80, 110]), { step: DAY });
  const zones = supportZones(daily);
  const main = zones.find((z) => z.touches === 3);
  assert.ok(main, 'expected a zone touched 3 times');
  assert.ok(main.low > 99.5 && main.low < 100 && main.high > 100.8 && main.high < 101);
  assert.ok(zones.some((z) => z.touches === 1 && near(z.low, 79.92, 0.01)));
  for (let i = 1; i < zones.length; i++) assert.ok(zones[i - 1].mid >= zones[i].mid, 'sorted high to low');
});

test('supportZones đánh dấu vùng có khối lượng giao dịch dày', () => {
  const range = Array.from({ length: 30 }, (_, i) => (i % 2 ? 91 : 89));
  const closes = [...range, ...path([91, 130], 20).slice(1)];
  const v = closes.map((_, i) => (i < 30 ? 10000 : 1000));
  const daily = series(closes, { step: DAY }).map((c, i) => ({ ...c, quoteVolume: v[i], takerBuyQuote: v[i] / 2 }));
  const zones = supportZones(daily);
  assert.ok(zones.some((z) => z.heavy && z.mid > 88 && z.mid < 92));
});

const SUPPORT = { low: 100, high: 102, mid: 101, touches: 3, heavy: false };
const RESIST = { low: 118, high: 120, mid: 119, touches: 2, heavy: false };

test('breakoutEvent: thủng hỗ trợ rồi đóng nến quay lại là failed breakdown', () => {
  const e = breakoutEvent(series([105, 104, 103, 99, 98, 101, 103]), [SUPPORT], []);
  assert.deepEqual(e, { kind: 'failed-breakdown', level: 100 });
});

test('breakoutEvent: thủng hỗ trợ và chưa lấy lại là breakdown', () => {
  const e = breakoutEvent(series([105, 104, 103, 103, 101, 99, 98]), [SUPPORT], []);
  assert.deepEqual(e, { kind: 'breakdown', level: 100 });
});

test('breakoutEvent: vượt kháng cự rồi rơi lại là failed breakout', () => {
  const e = breakoutEvent(series([115, 116, 118, 121, 122, 119, 117]), [], [RESIST]);
  assert.deepEqual(e, { kind: 'failed-breakout', level: 120 });
});

test('breakoutEvent: không có sự kiện khi giá đi trong vùng', () => {
  assert.equal(breakoutEvent(series([105, 104, 106, 105, 104, 105, 106]), [SUPPORT], [RESIST]), null);
});

const r = (code, extra = {}) => ({ code, ...extra });

test('decide: đủ tín hiệu tăng thì Có thể DCA', () => {
  const d = decide([r('bull-div'), r('failed-breakdown')]);
  assert.equal(d.verdict, 'buy');
  assert.equal(d.score, 4);
  assert.deepEqual(d.reasons.map((x) => x.tone), ['bull', 'bull']);
});

test('decide: đang thủng hỗ trợ thì không bao giờ ra Có thể DCA', () => {
  const d = decide([r('bull-div'), r('near-support'), r('buyers'), r('selling-weaker'), r('breakdown')]);
  assert.equal(d.score, 3);
  assert.equal(d.verdict, 'watch');
});

test('decide: phe bán áp đảo thì Chờ', () => {
  assert.equal(decide([r('sellers'), r('breakdown')]).verdict, 'wait');
});

test('decide: tín hiệu lẫn lộn thì Theo dõi', () => {
  assert.equal(decide([r('buyers')]).verdict, 'watch');
  assert.equal(decide([]).verdict, 'watch');
});

test('decide: BTC đang Chờ thì hạ tín hiệu altcoin xuống Theo dõi', () => {
  const d = decide([r('bull-div'), r('failed-breakdown')], { btcVerdict: 'wait' });
  assert.equal(d.verdict, 'watch');
  assert.ok(d.reasons.some((x) => x.code === 'btc-weak' && x.tone === 'bear'));
});

test('decide: chính BTC thì không xét bối cảnh BTC', () => {
  const d = decide([r('bull-div'), r('failed-breakdown')], { btcVerdict: 'wait', isBtc: true });
  assert.equal(d.verdict, 'buy');
  assert.ok(!d.reasons.some((x) => x.code === 'btc-weak'));
});

test('analyze: thiếu dữ liệu thì không kết luận', () => {
  const res = analyze({ h4: series(Array(10).fill(100)), d1: series(Array(10).fill(100), { step: DAY }) });
  assert.equal(res.verdict, null);
  assert.deepEqual(res.reasons.map((x) => x.code), ['not-enough-data']);
});

test('analyze: gom tín hiệu từ nến 4h và trả về kết luận kèm lý do', () => {
  const h4 = series([...Array(20).fill(120), ...BULL_DIV.closes], { buy: [...Array(20).fill(0.5), ...BULL_DIV.buy] });
  const d1 = series(path([130, 100, 125, 101, 128, 100.5, 120, 80, 110]), { step: DAY });
  const res = analyze({ h4, d1 });
  assert.ok(['buy', 'watch', 'wait'].includes(res.verdict));
  assert.ok(res.reasons.some((x) => x.code === 'bull-div'));
  assert.ok(near(res.price, 99));
  assert.ok(res.pressure.buyShare > 0);
});

test('analyze: mốc DCA lấy từ vùng hỗ trợ mạnh nằm dưới giá hiện tại', () => {
  const h4 = series(Array(40).fill(110));
  const d1 = series(path([130, 100, 125, 101, 128, 100.5, 120, 80, 110]), { step: DAY });
  const res = analyze({ h4, d1 });
  assert.ok(res.ladder.some((z) => z.touches === 3 && z.mid > 100 && z.mid < 101));
  for (const z of res.ladder) {
    assert.ok(z.mid < 110 * 0.98 && z.mid > 110 * 0.6, `level ${z.mid} out of range`);
    assert.ok(z.touches + (z.heavy ? 1 : 0) >= 2, 'only strong zones');
  }
});

test('dailyTrend: dưới MA50 và MA50 đi xuống là xu hướng giảm, ngược lại là tăng', () => {
  const down = series(path([200, 100], 70), { step: DAY });
  const up = series(path([100, 200], 70), { step: DAY });
  assert.equal(dailyTrend(down), 'down');
  assert.equal(dailyTrend(up), 'up');
  assert.equal(dailyTrend(series(Array(70).fill(100), { step: DAY })), null);
  assert.equal(dailyTrend(series(path([200, 100], 40), { step: DAY })), null, 'needs 60 days');
});

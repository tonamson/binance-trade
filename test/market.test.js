import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchSignal, scanSignals, nextCandleClose } from '../extension/market.js';

const H4 = 4 * 3600_000;
const DAY = 24 * 3600_000;

function series(n, { price = 100, buy = 0.5, step = H4 } = {}) {
  const buys = Array.isArray(buy) ? buy : Array(n).fill(buy);
  return Array.from({ length: n }, (_, i) => ({
    openTime: i * step, closeTime: (i + 1) * step - 1,
    open: price, high: price * 1.001, low: price * 0.999, close: price,
    volume: 10, quoteVolume: 1000, takerBuyQuote: 1000 * buys[i],
  }));
}

function fakeApi(data, { fail = new Set() } = {}) {
  const calls = [];
  return {
    calls,
    async candles(symbol, interval, limit) {
      calls.push({ symbol, interval, limit });
      if (fail.has(symbol)) throw new Error(`boom ${symbol}`);
      return data[symbol][interval];
    },
  };
}

const neutral = { '4h': series(41), '1d': series(41, { step: DAY }) };
// Sellers took over in the last 24h: buy share 50% → 40%.
const weak = { '4h': series(41, { buy: [...Array(35).fill(0.5), ...Array(6).fill(0.4)] }), '1d': series(41, { step: DAY }) };

test('fetchSignal lấy nến 4h và 1D của cặp USDT, bỏ nến chưa đóng', async () => {
  const api = fakeApi({ ETHUSDT: neutral });
  const now = 40 * H4 + 1000; // inside the 41st 4h candle, which is still open
  const res = await fetchSignal(api, 'ETH', { now });
  assert.deepEqual(api.calls.map((c) => [c.symbol, c.interval, c.limit]), [['ETHUSDT', '4h', 200], ['ETHUSDT', '1d', 365]]);
  assert.equal(res.candleTime, 40 * H4 - 1);
});

test('scanSignals tính BTC trước và dùng kết luận của BTC cho altcoin', async () => {
  const api = fakeApi({ BTCUSDT: weak, ETHUSDT: neutral });
  const got = {};
  const btcVerdict = await scanSignals({ api, assets: ['ETH'], now: 100 * DAY, onResult: (a, r) => { got[a] = r; } });
  assert.equal(api.calls[0].symbol, 'BTCUSDT');
  assert.equal(btcVerdict, 'wait');
  assert.equal(got.BTC.result.verdict, 'wait');
  assert.ok(got.ETH.result.reasons.some((r) => r.code === 'btc-weak'));
});

test('scanSignals báo lỗi riêng từng coin và vẫn quét tiếp các coin khác', async () => {
  const api = fakeApi({ BTCUSDT: neutral, SOLUSDT: neutral }, { fail: new Set(['ETHUSDT']) });
  const got = {};
  await scanSignals({ api, assets: ['ETH', 'SOL', 'BTC'], now: 100 * DAY, onResult: (a, r) => { got[a] = r; } });
  assert.match(got.ETH.error, /boom ETHUSDT/);
  assert.ok(got.SOL.result);
  assert.equal(api.calls.filter((c) => c.symbol === 'BTCUSDT').length, 2, 'BTC fetched once even when held');
});

test('nextCandleClose trả mốc đóng nến 4h kế tiếp theo giờ UTC', () => {
  assert.equal(nextCandleClose(0), H4);
  assert.equal(nextCandleClose(H4 - 1), H4);
  assert.equal(nextCandleClose(H4), 2 * H4);
});

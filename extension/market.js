// Fetches candles and runs the buy-timing analysis per coin. Public market data only: no key, no account calls.
import { analyze } from './signals.js';

export const H4_MS = 4 * 3600_000;

const closedOnly = (candles, now) => candles.filter((c) => c.closeTime < now);

/** Signal for one coin's USDT pair, from closed 4h (≈33 days) and daily (1 year) candles. */
export async function fetchSignal(api, asset, { btcVerdict = null, now = Date.now() } = {}) {
  const symbol = asset + 'USDT';
  const [h4, d1] = await Promise.all([api.candles(symbol, '4h', 200), api.candles(symbol, '1d', 365)]);
  return analyze({ h4: closedOnly(h4, now), d1: closedOnly(d1, now), btcVerdict, isBtc: asset === 'BTC' });
}

/**
 * BTC first (altcoin verdicts depend on it, and it is reported even when not held), then the rest
 * a few at a time. onResult(asset, { result } | { error }) fires per coin; one failure never stops the scan.
 * @returns BTC's verdict, or null when it could not be computed
 */
export async function scanSignals({ api, assets, onResult, now = Date.now(), concurrency = 3, signal }) {
  let btcVerdict = null;
  const run = async (asset) => {
    try {
      const result = await fetchSignal(api, asset, { btcVerdict, now });
      onResult(asset, { result });
      return result;
    } catch (e) {
      onResult(asset, { error: e?.message ?? String(e) });
      return null;
    }
  };

  btcVerdict = (await run('BTC'))?.verdict ?? null;
  const queue = assets.filter((a) => a !== 'BTC');
  const worker = async () => {
    while (queue.length > 0 && !signal?.aborted) await run(queue.shift());
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  return btcVerdict;
}

/** When the current 4h candle closes (Binance aligns them to UTC 00:00, 04:00, …). */
export function nextCandleClose(now, intervalMs = H4_MS) {
  return Math.floor(now / intervalMs) * intervalMs + intervalMs;
}

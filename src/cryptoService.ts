/**
 * Crypto price service — Kraken primary, Coinbase v2 fallback.
 *
 * Each public call tries Kraken first (with retry). On network error, non-2xx,
 * or a Kraken `error` array, the same request is retried against Coinbase.
 *
 * If both providers fail, the error is re-thrown so callers can fall back to
 * their own localStorage cache and surface a stale-data warning.
 */

import type {
  CoinKey,
  Currency,
  IPriceData,
  IHistoricalPriceData,
} from "./types";
import {
  withRetry,
  fetchMultiPriceKraken,
  fetchHistoricalDaysKraken,
  fetchPriceAtKraken,
  fetchMultiPriceCoinbase,
  fetchHistoricalDaysCoinbase,
  fetchPriceAtCoinbase,
} from "./apiProviders";

async function withFallback<T>(
  primary: () => Promise<T>,
  fallback: () => Promise<T>
): Promise<T> {
  try {
    return await withRetry(primary);
  } catch {
    return await withRetry(fallback);
  }
}

/**
 * Fetch current prices for multiple coins in multiple currencies.
 * Tries Kraken first, then Coinbase, each with up to 3 retries.
 */
export const getPriceMulti = async (
  fsyms: CoinKey[],
  tsyms: string[]
): Promise<IPriceData> =>
  withFallback(
    () => fetchMultiPriceKraken(fsyms, tsyms),
    () => fetchMultiPriceCoinbase(fsyms, tsyms)
  );

/**
 * Fetch the historical price for a single coin at a specific Unix timestamp.
 */
export const getPriceHistorical = async (
  fsym: CoinKey,
  tsyms: string[],
  ts: number
): Promise<IPriceData> =>
  withFallback(
    () => fetchPriceAtKraken(fsym, tsyms, ts),
    () => fetchPriceAtCoinbase(fsym, tsyms, ts)
  );

/**
 * Fetch OHLC history for a single coin covering `limit` days.
 * Tries Kraken first, then Coinbase, each with up to 3 retries.
 */
export const getPriceHistoricalDays = async (
  fsym: CoinKey,
  tsym: Currency = "AUD",
  limit: number = 10
): Promise<{ Data: IHistoricalPriceData[] }> =>
  withFallback(
    () => fetchHistoricalDaysKraken(fsym, tsym, limit),
    () => fetchHistoricalDaysCoinbase(fsym, tsym, limit)
  );

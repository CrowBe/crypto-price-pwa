/**
 * Price providers: Kraken (primary) helpers live in api.ts.
 * This module keeps the retry helper and the Coinbase v2 fallback.
 *
 * Coinbase is keyless and CORS-open. Spot and historic endpoints take one
 * coin per call: GET /v2/prices/{COIN}-{CURRENCY}/spot|historic.
 */

import axios from "axios";
import type {
  CoinKey,
  Currency,
  IHistoricalPriceData,
  IPriceData,
} from "./types";
import {
  assertKrakenOk,
  krakenGet,
  krakenIntervalForDays,
  krakenPair,
  parseKrakenPairKey,
  type KrakenOhlcRow,
  type KrakenTickerInfo,
} from "./api";

export const COINBASE_BASE = "https://api.coinbase.com/v2";

/**
 * Calls `fn` up to `maxAttempts` times. On failure, waits
 * baseDelayMs * 2^attempt ms before the next attempt.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  baseDelayMs = 1000
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts - 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, baseDelayMs * 2 ** attempt)
        );
      }
    }
  }
  throw lastError;
}

function toHistoricalPoint(
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number
): IHistoricalPriceData {
  return {
    time,
    open,
    high,
    low,
    close,
    volumefrom: volume,
    volumeto: 0,
    conversionType: "direct",
    conversionSymbol: "",
  };
}

function sliceToDays(
  rows: IHistoricalPriceData[],
  days: number
): IHistoricalPriceData[] {
  if (!rows.length) return rows;
  const cutoff = Math.floor(Date.now() / 1000) - days * 86_400;
  const sliced = rows.filter((row) => row.time >= cutoff);
  return sliced.length ? sliced : rows;
}

/** History charts label ranges longer than 1 day as calendar dates. */
export function aggregateDaily(
  rows: IHistoricalPriceData[]
): IHistoricalPriceData[] {
  const byDay = new Map<number, IHistoricalPriceData>();
  for (const row of rows) {
    const day = Math.floor(row.time / 86_400) * 86_400;
    const existing = byDay.get(day);
    if (!existing) {
      byDay.set(day, { ...row, time: day });
      continue;
    }
    existing.high = Math.max(existing.high, row.high);
    existing.low = Math.min(existing.low, row.low);
    existing.close = row.close;
    existing.volumefrom += row.volumefrom;
  }
  return [...byDay.values()].sort((a, b) => a.time - b.time);
}

function finalizeHistory(
  rows: IHistoricalPriceData[],
  days: number
): IHistoricalPriceData[] {
  const sliced = sliceToDays(rows, days);
  return days > 1 ? aggregateDaily(sliced) : sliced;
}

export async function fetchMultiPriceKraken(
  coins: CoinKey[],
  currencies: string[]
): Promise<IPriceData> {
  const pairs = coins.flatMap((coin) =>
    currencies.map((currency) => krakenPair(coin, currency))
  );
  const payload = await krakenGet<Record<string, KrakenTickerInfo>>("/Ticker", {
    pair: pairs.join(","),
  });
  const result = assertKrakenOk(payload);

  const prices: IPriceData = {};
  for (const [key, ticker] of Object.entries(result)) {
    const parsed = parseKrakenPairKey(key);
    if (!parsed) continue;
    if (!coins.includes(parsed.coin)) continue;
    const last = ticker?.c?.[0];
    if (last === undefined) continue;
    if (!prices[parsed.coin]) prices[parsed.coin] = {};
    prices[parsed.coin]![parsed.currency] = String(last);
  }

  for (const coin of coins) {
    for (const currency of currencies) {
      if (!prices[coin]?.[currency.toUpperCase()] && !prices[coin]?.[currency]) {
        throw new Error(`Kraken ticker missing ${coin}/${currency}`);
      }
    }
  }

  return prices;
}

export async function fetchHistoricalDaysKraken(
  coin: CoinKey,
  currency: Currency,
  days: number
): Promise<{ Data: IHistoricalPriceData[] }> {
  const interval = krakenIntervalForDays(days);
  const pair = krakenPair(coin, currency);
  const payload = await krakenGet<Record<string, KrakenOhlcRow[] | number>>(
    "/OHLC",
    { pair, interval }
  );
  const result = assertKrakenOk(payload);

  const series = Object.entries(result).find(([key]) => key !== "last")?.[1];
  if (!Array.isArray(series) || series.length === 0) {
    throw new Error(`Kraken OHLC missing candles for ${pair}`);
  }

  const rows = series.map((candle) =>
    toHistoricalPoint(
      candle[0],
      Number(candle[1]),
      Number(candle[2]),
      Number(candle[3]),
      Number(candle[4]),
      Number(candle[6])
    )
  );

  return { Data: finalizeHistory(rows, days) };
}

export async function fetchPriceAtKraken(
  coin: CoinKey,
  currencies: string[],
  ts: number
): Promise<IPriceData> {
  const result: IPriceData = {};
  for (const currency of currencies) {
    const history = await fetchHistoricalDaysKraken(
      coin,
      currency as Currency,
      1
    );
    const candle =
      [...history.Data].reverse().find((row) => row.time <= ts) ??
      history.Data[0];
    if (!candle) {
      throw new Error(`Kraken has no candle for ${coin} at ${ts}`);
    }
    if (!result[coin]) result[coin] = {};
    result[coin]![currency] = String(candle.close);
  }
  return result;
}

interface CoinbaseSpotResponse {
  data?: { amount?: string; base?: string; currency?: string };
}

interface CoinbaseHistoricResponse {
  data?: { prices?: { price: string; time: string }[] };
}

export function coinbasePeriodForDays(
  days: number
): "day" | "week" | "month" | "year" {
  if (days <= 1) return "day";
  if (days <= 7) return "week";
  if (days <= 31) return "month";
  return "year";
}

export async function fetchMultiPriceCoinbase(
  coins: CoinKey[],
  currencies: string[]
): Promise<IPriceData> {
  const prices: IPriceData = {};
  for (const coin of coins) {
    prices[coin] = {};
    for (const currency of currencies) {
      const { data } = await axios.get<CoinbaseSpotResponse>(
        `${COINBASE_BASE}/prices/${coin}-${currency.toUpperCase()}/spot`
      );
      const amount = data.data?.amount;
      if (amount === undefined) {
        throw new Error(`Coinbase spot missing ${coin}/${currency}`);
      }
      prices[coin]![currency] = String(amount);
    }
  }
  return prices;
}

export async function fetchHistoricalDaysCoinbase(
  coin: CoinKey,
  currency: Currency,
  days: number
): Promise<{ Data: IHistoricalPriceData[] }> {
  const period = coinbasePeriodForDays(days);
  const { data } = await axios.get<CoinbaseHistoricResponse>(
    `${COINBASE_BASE}/prices/${coin}-${currency}/historic`,
    { params: { period } }
  );
  const prices = data.data?.prices;
  if (!prices?.length) {
    throw new Error(`Coinbase historic missing ${coin}/${currency}`);
  }

  const rows = prices
    .map((point) => {
      const close = Number(point.price);
      return toHistoricalPoint(
        Number(point.time),
        close,
        close,
        close,
        close,
        0
      );
    })
    .sort((a, b) => a.time - b.time);

  return { Data: finalizeHistory(rows, days) };
}

export async function fetchPriceAtCoinbase(
  coin: CoinKey,
  currencies: string[],
  ts: number
): Promise<IPriceData> {
  const result: IPriceData = {};
  for (const currency of currencies) {
    const history = await fetchHistoricalDaysCoinbase(
      coin,
      currency as Currency,
      1
    );
    const candle =
      [...history.Data].reverse().find((row) => row.time <= ts) ??
      history.Data[0];
    if (!candle) {
      throw new Error(`Coinbase has no price for ${coin} at ${ts}`);
    }
    if (!result[coin]) result[coin] = {};
    result[coin]![currency] = String(candle.close);
  }
  return result;
}

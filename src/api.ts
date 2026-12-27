/**
 * Kraken public REST client (keyless).
 *
 * Live prices: GET /0/public/Ticker?pair=...
 * History:     GET /0/public/OHLC?pair=...&interval=...
 *
 * Pair names are requested with Kraken altnames (XBTAUD, XDGAUD, …).
 * Responses may key results by altname or by the internal id (XXBTZAUD).
 */

import axios from "axios";
import type { CoinKey, Currency } from "./types";

export const KRAKEN_BASE = "https://api.kraken.com/0/public";

/** Kraken uses XBT for Bitcoin and XDG for Dogecoin. */
export const KRAKEN_BASE_ASSET: Record<CoinKey, string> = {
  BTC: "XBT",
  ETH: "ETH",
  XRP: "XRP",
  SOL: "SOL",
  DOGE: "XDG",
  ADA: "ADA",
  LTC: "LTC",
};

const KRAKEN_BASE_ALIASES: Record<string, CoinKey> = {
  XBT: "BTC",
  XXBT: "BTC",
  BTC: "BTC",
  ETH: "ETH",
  XETH: "ETH",
  XRP: "XRP",
  XXRP: "XRP",
  SOL: "SOL",
  XDG: "DOGE",
  XXDG: "DOGE",
  DOGE: "DOGE",
  ADA: "ADA",
  LTC: "LTC",
  XLTC: "LTC",
};

const QUOTE_ALIASES: Record<string, string> = {
  AUD: "AUD",
  ZAUD: "AUD",
  USD: "USD",
  ZUSD: "USD",
  EUR: "EUR",
  ZEUR: "EUR",
  GBP: "GBP",
  ZGBP: "GBP",
};

export interface KrakenTickerInfo {
  c: [string, string];
}

export interface KrakenResponse<T> {
  error: string[];
  result?: T;
}

/** OHLC row: [time, open, high, low, close, vwap, volume, count] */
export type KrakenOhlcRow = [
  number,
  string,
  string,
  string,
  string,
  string,
  string,
  number,
];

export function krakenPair(coin: CoinKey, currency: string): string {
  return `${KRAKEN_BASE_ASSET[coin]}${currency.toUpperCase()}`;
}

export function parseKrakenPairKey(
  key: string
): { coin: CoinKey; currency: string } | null {
  const upper = key.toUpperCase().replace("/", "");
  const quotes = Object.keys(QUOTE_ALIASES).sort((a, b) => b.length - a.length);
  for (const quote of quotes) {
    if (!upper.endsWith(quote)) continue;
    const base = upper.slice(0, -quote.length);
    const coin = KRAKEN_BASE_ALIASES[base];
    const currency = QUOTE_ALIASES[quote];
    if (coin && currency) return { coin, currency };
  }
  return null;
}

export function assertKrakenOk<T>(payload: KrakenResponse<T>): T {
  if (payload.error?.length) {
    throw new Error(`Kraken error: ${payload.error.join("; ")}`);
  }
  if (!payload.result) {
    throw new Error("Kraken response missing result");
  }
  return payload.result;
}

/**
 * Pick a Kraken OHLC interval (minutes) whose last 720 candles cover `days`.
 * 5m → 60h, 15m → 7.5d, 60m → 30d, 240m → 120d, 1440m → 720d.
 */
export function krakenIntervalForDays(days: number): number {
  if (days <= 2) return 5;
  if (days <= 7) return 15;
  if (days <= 30) return 60;
  if (days <= 120) return 240;
  return 1440;
}

const KRAKEN_MIN_INTERVAL_MS = import.meta.env.MODE === "test" ? 0 : 1100;

type KrakenJob = {
  run: () => Promise<void>;
};

const highPriorityJobs: KrakenJob[] = [];
const lowPriorityJobs: KrakenJob[] = [];
let pumping = false;
let lastKrakenAt = 0;

async function pumpKrakenQueue(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (highPriorityJobs.length || lowPriorityJobs.length) {
      const wait = Math.max(0, lastKrakenAt + KRAKEN_MIN_INTERVAL_MS - Date.now());
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      const job = highPriorityJobs.shift() ?? lowPriorityJobs.shift();
      if (!job) break;
      lastKrakenAt = Date.now();
      await job.run();
    }
  } finally {
    pumping = false;
    if (highPriorityJobs.length || lowPriorityJobs.length) {
      void pumpKrakenQueue();
    }
  }
}

function enqueueKraken<T>(
  fn: () => Promise<T>,
  priority: "high" | "low"
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const job: KrakenJob = {
      run: async () => {
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
      },
    };
    (priority === "high" ? highPriorityJobs : lowPriorityJobs).push(job);
    void pumpKrakenQueue();
  });
}

export async function krakenGet<T>(
  path: string,
  params: Record<string, string | number>
): Promise<KrakenResponse<T>> {
  const priority = path === "/Ticker" ? "high" : "low";
  return enqueueKraken(async () => {
    const response = await axios.get<KrakenResponse<T>>(`${KRAKEN_BASE}${path}`, {
      params,
      headers: { Accept: "application/json" },
    });
    return response.data;
  }, priority);
}

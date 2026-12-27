import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  krakenIntervalForDays,
  krakenPair,
  parseKrakenPairKey,
  assertKrakenOk,
} from "./api";
import {
  withRetry,
  coinbasePeriodForDays,
  fetchMultiPriceKraken,
  fetchHistoricalDaysKraken,
  aggregateDaily,
} from "./apiProviders";

vi.mock("axios", () => ({
  default: {
    get: vi.fn(),
  },
}));

import axios from "axios";

const mockGet = vi.mocked(axios.get);

beforeEach(() => {
  mockGet.mockReset();
});

describe("withRetry", () => {
  it("returns the result immediately on first success", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    const result = await withRetry(fn, 3, 0);
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries on failure and succeeds on the second attempt", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("fail"))
      .mockResolvedValueOnce("ok");

    const result = await withRetry(fn, 3, 0);
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("throws the last error after exhausting all attempts", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("fail 1"))
      .mockRejectedValueOnce(new Error("fail 2"))
      .mockRejectedValueOnce(new Error("fail 3"));

    await expect(withRetry(fn, 3, 0)).rejects.toThrow("fail 3");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("respects maxAttempts=1 (no retries)", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("immediate fail"));

    await expect(withRetry(fn, 1, 0)).rejects.toThrow("immediate fail");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry after a successful first call", async () => {
    const fn = vi.fn().mockResolvedValue(42);
    await withRetry(fn, 3, 0);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("Kraken pair mapping", () => {
  it("maps BTC to XBT and DOGE to XDG in altnames", () => {
    expect(krakenPair("BTC", "AUD")).toBe("XBTAUD");
    expect(krakenPair("ETH", "AUD")).toBe("ETHAUD");
    expect(krakenPair("XRP", "AUD")).toBe("XRPAUD");
    expect(krakenPair("SOL", "AUD")).toBe("SOLAUD");
    expect(krakenPair("DOGE", "AUD")).toBe("XDGAUD");
    expect(krakenPair("ADA", "AUD")).toBe("ADAAUD");
    expect(krakenPair("LTC", "AUD")).toBe("LTCAUD");
  });

  it("parses both altname and internal Kraken result keys", () => {
    expect(parseKrakenPairKey("XBTAUD")).toEqual({ coin: "BTC", currency: "AUD" });
    expect(parseKrakenPairKey("XXBTZAUD")).toEqual({
      coin: "BTC",
      currency: "AUD",
    });
    expect(parseKrakenPairKey("XETHZAUD")).toEqual({
      coin: "ETH",
      currency: "AUD",
    });
    expect(parseKrakenPairKey("XLTCZAUD")).toEqual({
      coin: "LTC",
      currency: "AUD",
    });
    expect(parseKrakenPairKey("XXBTZUSD")).toEqual({
      coin: "BTC",
      currency: "USD",
    });
    expect(parseKrakenPairKey("XDGAUD")).toEqual({
      coin: "DOGE",
      currency: "AUD",
    });
    expect(parseKrakenPairKey("XBT/AUD")).toEqual({
      coin: "BTC",
      currency: "AUD",
    });
  });
});

describe("Kraken parse", () => {
  it("throws when the error array is non-empty", () => {
    expect(() =>
      assertKrakenOk({ error: ["EQuery:Unknown asset pair"] })
    ).toThrow("Kraken error: EQuery:Unknown asset pair");
  });

  it("parses ticker last-trade prices keyed by altname or internal id", async () => {
    mockGet.mockResolvedValueOnce({
      data: {
        error: [],
        result: {
          XXBTZAUD: { c: ["150000.1", "0.01"] },
          ETHAUD: { c: ["5000.5", "1.2"] },
        },
      },
    });

    const result = await fetchMultiPriceKraken(["BTC", "ETH"], ["AUD"]);
    expect(result).toEqual({
      BTC: { AUD: "150000.1" },
      ETH: { AUD: "5000.5" },
    });
    expect(mockGet).toHaveBeenCalledWith(
      "https://api.kraken.com/0/public/Ticker",
      expect.objectContaining({
        params: { pair: "XBTAUD,ETHAUD" },
      })
    );
  });

  it("parses OHLC candles into the historical data shape", async () => {
    const now = Math.floor(Date.now() / 1000);
    mockGet.mockResolvedValueOnce({
      data: {
        error: [],
        result: {
          XBTAUD: [
            [now - 3600, "100", "110", "90", "105", "102", "12.5", 8],
            [now - 1800, "105", "120", "104", "118", "110", "9.1", 4],
          ],
          last: now,
        },
      },
    });

    const result = await fetchHistoricalDaysKraken("BTC", "AUD", 1);
    expect(result.Data).toHaveLength(2);
    expect(result.Data[0]).toMatchObject({
      time: now - 3600,
      open: 100,
      high: 110,
      low: 90,
      close: 105,
      volumefrom: 12.5,
    });
    expect(result.Data[1]?.close).toBe(118);
  });

  it("runs a waiting ticker request before queued OHLC requests", async () => {
    const now = Math.floor(Date.now() / 1000);
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;

    mockGet.mockImplementation((url: string) => {
      order.push(url);
      if (order.length === 1) {
        return new Promise((resolve) => {
          releaseFirst = () =>
            resolve({
              data: {
                error: [],
                result: {
                  XBTAUD: [[now - 60, "1", "1", "1", "1", "1", "1", 1]],
                  last: now,
                },
              },
            });
        });
      }
      if (url.includes("/Ticker")) {
        return Promise.resolve({
          data: {
            error: [],
            result: { XBTAUD: { c: ["150000", "0.1"] } },
          },
        });
      }
      return Promise.resolve({
        data: {
          error: [],
          result: {
            ETHAUD: [[now - 60, "1", "1", "1", "1", "1", "1", 1]],
            last: now,
          },
        },
      });
    });

    const first = fetchHistoricalDaysKraken("BTC", "AUD", 1);
    await vi.waitFor(() => expect(order).toHaveLength(1));
    const second = fetchHistoricalDaysKraken("ETH", "AUD", 1);
    const ticker = fetchMultiPriceKraken(["BTC"], ["AUD"]);
    releaseFirst?.();
    await Promise.all([first, second, ticker]);

    expect(order[1]).toContain("/Ticker");
    expect(order[2]).toContain("/OHLC");
  });

  it("returns one daily candle per UTC day for multi-day history", async () => {
    const day = Math.floor(Date.now() / 1000 / 86_400) * 86_400 - 86_400;
    mockGet.mockResolvedValueOnce({
      data: {
        error: [],
        result: {
          XBTAUD: [
            [day + 3600, "100", "110", "90", "105", "102", "12.5", 8],
            [day + 7200, "105", "120", "104", "118", "110", "9.1", 4],
          ],
          last: day + 7200,
        },
      },
    });

    const result = await fetchHistoricalDaysKraken("BTC", "AUD", 7);
    expect(result.Data).toHaveLength(1);
    expect(result.Data[0]).toMatchObject({
      time: day,
      open: 100,
      high: 120,
      low: 90,
      close: 118,
      volumefrom: 21.6,
    });
  });
});

describe("history interval mapping", () => {
  it("picks Kraken intervals that cover each UI range within 720 candles", () => {
    expect(krakenIntervalForDays(1)).toBe(5);
    expect(krakenIntervalForDays(7)).toBe(15);
    expect(krakenIntervalForDays(10)).toBe(60);
    expect(krakenIntervalForDays(30)).toBe(60);
    expect(krakenIntervalForDays(90)).toBe(240);
    expect(krakenIntervalForDays(180)).toBe(1440);
    expect(krakenIntervalForDays(365)).toBe(1440);
  });

  it("requests the mapped interval on the OHLC endpoint", async () => {
    const now = Math.floor(Date.now() / 1000);
    mockGet.mockResolvedValue({
      data: {
        error: [],
        result: {
          ETHAUD: [[now - 60, "1", "1", "1", "1", "1", "1", 1]],
          last: now,
        },
      },
    });

    await fetchHistoricalDaysKraken("ETH", "AUD", 1);
    expect(mockGet).toHaveBeenLastCalledWith(
      "https://api.kraken.com/0/public/OHLC",
      expect.objectContaining({ params: { pair: "ETHAUD", interval: 5 } })
    );

    await fetchHistoricalDaysKraken("ETH", "AUD", 7);
    expect(mockGet).toHaveBeenLastCalledWith(
      "https://api.kraken.com/0/public/OHLC",
      expect.objectContaining({ params: { pair: "ETHAUD", interval: 15 } })
    );

    await fetchHistoricalDaysKraken("ETH", "AUD", 30);
    expect(mockGet).toHaveBeenLastCalledWith(
      "https://api.kraken.com/0/public/OHLC",
      expect.objectContaining({ params: { pair: "ETHAUD", interval: 60 } })
    );

    await fetchHistoricalDaysKraken("ETH", "AUD", 365);
    expect(mockGet).toHaveBeenLastCalledWith(
      "https://api.kraken.com/0/public/OHLC",
      expect.objectContaining({ params: { pair: "ETHAUD", interval: 1440 } })
    );
  });

  it("aggregates multi-day history to one point per UTC day", () => {
    const day = 1_700_000_000 - (1_700_000_000 % 86_400);
    const points = aggregateDaily([
      {
        time: day + 3600,
        open: 100,
        high: 110,
        low: 90,
        close: 105,
        volumefrom: 1,
        volumeto: 0,
        conversionType: "direct",
        conversionSymbol: "",
      },
      {
        time: day + 7200,
        open: 105,
        high: 120,
        low: 104,
        close: 118,
        volumefrom: 2,
        volumeto: 0,
        conversionType: "direct",
        conversionSymbol: "",
      },
    ]);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({
      time: day,
      open: 100,
      high: 120,
      low: 90,
      close: 118,
      volumefrom: 3,
    });
  });

  it("maps Coinbase historic periods for the same ranges", () => {
    expect(coinbasePeriodForDays(1)).toBe("day");
    expect(coinbasePeriodForDays(7)).toBe("week");
    expect(coinbasePeriodForDays(30)).toBe("month");
    expect(coinbasePeriodForDays(90)).toBe("year");
    expect(coinbasePeriodForDays(365)).toBe("year");
  });
});

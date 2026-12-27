import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IHistoricalPriceData } from "./types";
import {
  getPriceMulti,
  getPriceHistorical,
  getPriceHistoricalDays,
} from "./cryptoService";

vi.mock("axios", () => ({
  default: {
    get: vi.fn(),
  },
}));

vi.mock("./apiProviders", async () => {
  const actual = await vi.importActual<typeof import("./apiProviders")>(
    "./apiProviders"
  );
  return {
    ...actual,
    withRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
  };
});

import axios from "axios";
import { withRetry } from "./apiProviders";

const mockGet = vi.mocked(axios.get);
const mockWithRetry = vi.mocked(withRetry);

const now = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  vi.clearAllMocks();
  mockWithRetry.mockImplementation((fn) => fn());
});

function krakenTicker(result: Record<string, { c: [string, string] }>) {
  return { data: { error: [], result } };
}

function krakenOhlc(pair: string, close: string) {
  const t = now();
  return {
    data: {
      error: [],
      result: {
        [pair]: [[t - 3600, close, close, close, close, close, "1", 1]],
        last: t,
      },
    },
  };
}

describe("getPriceMulti", () => {
  it("returns data from Kraken when it succeeds", async () => {
    mockGet.mockResolvedValueOnce(
      krakenTicker({
        XBTAUD: { c: ["150000", "0.1"] },
        ETHAUD: { c: ["5000", "1"] },
      })
    );

    const result = await getPriceMulti(["BTC", "ETH"], ["AUD"]);

    expect(mockGet).toHaveBeenCalledWith(
      "https://api.kraken.com/0/public/Ticker",
      expect.objectContaining({ params: { pair: "XBTAUD,ETHAUD" } })
    );
    expect(result).toEqual({
      BTC: { AUD: "150000" },
      ETH: { AUD: "5000" },
    });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("falls back to Coinbase when Kraken returns a network error", async () => {
    mockGet.mockRejectedValueOnce(new Error("Network Error"));
    mockGet.mockResolvedValueOnce({
      data: { data: { amount: "149000", base: "BTC", currency: "AUD" } },
    });

    const result = await getPriceMulti(["BTC"], ["AUD"]);

    expect(mockGet).toHaveBeenNthCalledWith(
      2,
      "https://api.coinbase.com/v2/prices/BTC-AUD/spot"
    );
    expect(result).toEqual({ BTC: { AUD: "149000" } });
  });

  it("falls back to Coinbase when Kraken returns a non-2xx response", async () => {
    mockGet.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 503 },
      message: "Request failed with status code 503",
    });
    mockGet.mockResolvedValueOnce({
      data: { data: { amount: "148000", base: "BTC", currency: "AUD" } },
    });

    const result = await getPriceMulti(["BTC"], ["AUD"]);
    expect(result).toEqual({ BTC: { AUD: "148000" } });
  });

  it("falls back to Coinbase when Kraken returns an error array", async () => {
    mockGet.mockResolvedValueOnce({
      data: { error: ["EAPI:Rate limit exceeded"] },
    });
    mockGet.mockResolvedValueOnce({
      data: { data: { amount: "147000", base: "BTC", currency: "AUD" } },
    });

    const result = await getPriceMulti(["BTC"], ["AUD"]);
    expect(result).toEqual({ BTC: { AUD: "147000" } });
  });

  it("throws when both Kraken and Coinbase fail", async () => {
    mockGet.mockRejectedValueOnce(new Error("Kraken down"));
    mockGet.mockRejectedValueOnce(new Error("Coinbase down"));

    await expect(getPriceMulti(["BTC"], ["AUD"])).rejects.toThrow(
      "Coinbase down"
    );
  });
});

describe("getPriceHistorical", () => {
  it("returns the Kraken candle close at or before the timestamp", async () => {
    const ts = now();
    mockGet.mockResolvedValueOnce(krakenOhlc("XBTAUD", "40000.00"));

    const result = await getPriceHistorical("BTC", ["AUD"], ts);

    expect(mockGet).toHaveBeenCalledWith(
      "https://api.kraken.com/0/public/OHLC",
      expect.objectContaining({ params: { pair: "XBTAUD", interval: 5 } })
    );
    expect(result).toEqual({ BTC: { AUD: "40000" } });
  });

  it("falls back to Coinbase historic when Kraken fails", async () => {
    const ts = now();
    mockGet.mockRejectedValueOnce(new Error("Network error"));
    mockGet.mockResolvedValueOnce({
      data: {
        data: {
          prices: [{ price: "39000.00", time: String(ts - 60) }],
        },
      },
    });

    const result = await getPriceHistorical("BTC", ["AUD"], ts);
    expect(result).toEqual({ BTC: { AUD: "39000" } });
  });
});

describe("getPriceHistoricalDays", () => {
  const mockHistoricalData: IHistoricalPriceData[] = [
    {
      time: 1700000000,
      high: 45000,
      low: 40000,
      open: 42000,
      close: 44000,
      volumefrom: 100,
      volumeto: 4400000,
      conversionType: "direct",
      conversionSymbol: "",
    },
  ];

  it("returns data from Kraken when it succeeds", async () => {
    mockGet.mockResolvedValueOnce(krakenOhlc("XBTAUD", "44000"));

    const result = await getPriceHistoricalDays("BTC", "AUD", 10);

    expect(mockGet).toHaveBeenCalledWith(
      "https://api.kraken.com/0/public/OHLC",
      expect.objectContaining({ params: { pair: "XBTAUD", interval: 60 } })
    );
    expect(result.Data[0]?.close).toBe(44000);
  });

  it("falls back to Coinbase when Kraken fails", async () => {
    const t = now();
    mockGet.mockRejectedValueOnce(new Error("Rate limited"));
    mockGet.mockResolvedValueOnce({
      data: {
        data: {
          prices: [{ price: "43000", time: String(t - 120) }],
        },
      },
    });

    const result = await getPriceHistoricalDays("BTC", "AUD", 10);

    expect(mockGet).toHaveBeenNthCalledWith(
      2,
      "https://api.coinbase.com/v2/prices/BTC-AUD/historic",
      expect.objectContaining({ params: { period: "month" } })
    );
    expect(result.Data[0]?.close).toBe(43000);
  });

  it("uses AUD and limit=10 as defaults", async () => {
    mockGet.mockResolvedValueOnce(krakenOhlc("ETHAUD", "5000"));

    await getPriceHistoricalDays("ETH");

    expect(mockGet).toHaveBeenCalledWith(
      "https://api.kraken.com/0/public/OHLC",
      expect.objectContaining({ params: { pair: "ETHAUD", interval: 60 } })
    );
  });

  it("throws when both providers fail", async () => {
    mockGet.mockRejectedValueOnce(new Error("Kraken down"));
    mockGet.mockRejectedValueOnce(new Error("Coinbase down"));

    await expect(getPriceHistoricalDays("BTC")).rejects.toThrow("Coinbase down");
  });

  it("keeps the historical point shape used by the chart", async () => {
    mockGet.mockResolvedValueOnce(krakenOhlc("XBTAUD", "44000"));
    const result = await getPriceHistoricalDays("BTC", "AUD", 10);
    expect(result.Data[0]).toEqual(
      expect.objectContaining({
        conversionType: mockHistoricalData[0]?.conversionType,
        conversionSymbol: mockHistoricalData[0]?.conversionSymbol,
      })
    );
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import Today from "./Today";

// Mock cryptoService so no real HTTP calls are made
vi.mock("../cryptoService", () => ({
  getPriceMulti: vi.fn(),
}));

import { getPriceMulti } from "../cryptoService";

const mockGetPriceMulti = vi.mocked(getPriceMulti);

const mockApiResponse = {
  BTC: { AUD: "150000" },
  ETH: { AUD: "5000" },
  XRP: { AUD: "1.20" },
  SOL: { AUD: "250" },
  DOGE: { AUD: "0.30" },
  ADA: { AUD: "0.90" },
  LTC: { AUD: "120" },
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  // jsdom defaults: online
  Object.defineProperty(navigator, "onLine", { value: true, writable: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Today", () => {
  it("shows loading skeleton on initial render", () => {
    mockGetPriceMulti.mockReturnValue(new Promise(() => {})); // never resolves

    render(<Today currency="AUD" />);
    // Skeleton cards should be in the DOM while loading
    const skeletons = document.querySelectorAll(".skeleton");
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it("renders coin cards after successful data fetch", async () => {
    mockGetPriceMulti.mockResolvedValue(mockApiResponse);

    render(<Today currency="AUD" />);

    await waitFor(() => {
      expect(screen.getByText("Bitcoin")).toBeInTheDocument();
    });

    expect(screen.getByText("Ethereum")).toBeInTheDocument();
    expect(screen.getByText("Solana")).toBeInTheDocument();
  });

  it("displays formatted prices for the selected currency", async () => {
    mockGetPriceMulti.mockResolvedValue(mockApiResponse);

    render(<Today currency="AUD" />);

    await waitFor(() => {
      // Formatted BTC price should be present
      expect(screen.getByText(/150,000/)).toBeInTheDocument();
    });
  });

  it("shows error state when API call fails", async () => {
    mockGetPriceMulti.mockRejectedValue(new Error("API down"));

    render(<Today currency="AUD" />);

    await waitFor(() => {
      expect(screen.getByText("Try again")).toBeInTheDocument();
    });
  });

  it("restores from localStorage when offline", async () => {
    Object.defineProperty(navigator, "onLine", { value: false, writable: true });

    const cached = {
      date: "12:00",
      BTC: "A$150,000.00",
      ETH: "A$5,000.00",
      XRP: "A$1.20",
      SOL: "A$250.00",
      DOGE: "A$0.30",
      ADA: "A$0.90",
      LTC: "A$120.00",
    };
    localStorage.setItem("today-state", JSON.stringify(cached));

    render(<Today currency="AUD" />);

    await waitFor(() => {
      expect(screen.getByText("Bitcoin")).toBeInTheDocument();
    });

    expect(mockGetPriceMulti).not.toHaveBeenCalled();
  });

  it("calls onPriceUpdate callback with raw numeric prices", async () => {
    mockGetPriceMulti.mockResolvedValue(mockApiResponse);
    const onPriceUpdate = vi.fn();

    render(<Today currency="AUD" onPriceUpdate={onPriceUpdate} />);

    await waitFor(() => {
      expect(onPriceUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ BTC: 150000 })
      );
    });
  });

  it("ignores a stale price response after the currency changes", async () => {
    let resolveAud: ((value: typeof mockApiResponse) => void) | undefined;
    const usdResponse = {
      BTC: { USD: "50000" },
      ETH: { USD: "2000" },
      XRP: { USD: "0.50" },
      SOL: { USD: "80" },
      DOGE: { USD: "0.10" },
      ADA: { USD: "0.40" },
      LTC: { USD: "40" },
    };

    mockGetPriceMulti
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAud = resolve;
          })
      )
      .mockResolvedValueOnce(usdResponse);

    const { rerender } = render(<Today currency="AUD" />);
    rerender(<Today currency="USD" />);

    await waitFor(() => {
      expect(screen.getByText(/50,000/)).toBeInTheDocument();
    });

    resolveAud?.(mockApiResponse);

    await waitFor(() => {
      expect(screen.getByText(/50,000/)).toBeInTheDocument();
    });
    expect(screen.queryByText(/150,000/)).not.toBeInTheDocument();
    expect(screen.getAllByText("USD price").length).toBeGreaterThan(0);
  });

  it("polls prices again after 60 seconds", async () => {
    vi.useFakeTimers();
    mockGetPriceMulti.mockResolvedValue(mockApiResponse);

    render(<Today currency="AUD" />);

    await vi.waitFor(() => {
      expect(mockGetPriceMulti).toHaveBeenCalledTimes(1);
    });

    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => {
      expect(mockGetPriceMulti).toHaveBeenCalledTimes(2);
    });

    vi.useRealTimers();
  });
});

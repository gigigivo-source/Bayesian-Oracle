// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommanderView } from "./_components/CommanderView";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/v4-predictor",
  useSearchParams: () => new URLSearchParams("week=8"),
}));

const SNAPSHOT = {
  id: "snapshot-1",
  generatedAt: "2027-10-24T13:30:00.000Z",
  earliestKickoffAt: "2027-10-24T16:00:00.000Z",
  cutoffAt: "2027-10-24T15:00:00.000Z",
  locked: false,
  nextUpdateAt: "2027-10-24T14:30:00.000Z",
};

const quoteOverround = 1 / 2 + 1 / 3.5 + 1 / 4;
const quoteProbabilities = [1 / 2 / quoteOverround, 1 / 3.5 / quoteOverround, 1 / 4 / quoteOverround] as [number, number, number];

const SLATE = {
  week: 8,
  engine: "v8",
  snapshot: SNAPSHOT,
  fixtures: [{
    fixtureId: "fixture-1",
    kickoffAt: "2027-10-24T16:00:00.000Z",
    leagueSlug: "eng.1",
    home: { name: "Arsenal", logo: null },
    away: { name: "Chelsea", logo: null },
    state: "pre",
    actual: null,
    prediction: "2-1",
    category: "V8: NO-CHEAT ENSEMBLE",
    targetPts: 20,
    status: "ready",
    insufficientReason: null,
    v8: null,
    form: null,
    market: {
      home: 2,
      draw: 3.5,
      away: 4,
      bookmaker: "Bet365",
      observedAt: "2027-10-24T13:00:00.000Z",
      timestampBasis: "client-observed-response",
      probabilities: quoteProbabilities,
      overround: quoteOverround,
    },
  }],
};

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

let root: Root | null = null;
let quoteRequests = 0;

async function renderCommander(container: HTMLElement) {
  root = createRoot(container);
  await act(async () => {
    root!.render(<CommanderView />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  quoteRequests = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/v8-predictor/auto")) return jsonResponse(SLATE);
    if (url.includes("/api/v8-predictor/quote-check")) {
      quoteRequests += 1;
      expect(init?.method).toBe("POST");
      return jsonResponse({
        status: "ok",
        snapshotId: SNAPSHOT.id,
        checks: [{
          fixtureId: "fixture-1",
          status: "stale",
          bookmaker: "Bet365",
          market: "h2h",
          selection: "Home",
          snapshotProbability: 0.5,
          liveProbability: 0.6,
          drift: 0.2,
          observedAt: "2027-10-24T14:00:00.000Z",
        }],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("Option B quote staleness latch", () => {
  it("checks in the background, blocks submission, and keeps the warning after a reload", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await renderCommander(container);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("STALE");
    expect(container.querySelector('[data-quote-status="stale"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
    expect(quoteRequests).toBe(1);

    await act(async () => root!.unmount());
    root = null;
    const reloaded = document.createElement("div");
    document.body.appendChild(reloaded);
    await renderCommander(reloaded);
    expect(reloaded.textContent).toContain("STALE");
    expect(reloaded.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
    expect(quoteRequests).toBe(1);
  });

  it("rejects an inconsistent current quote instead of unlocking Change", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v8-predictor/auto")) return jsonResponse(SLATE);
      if (url.includes("/api/v8-predictor/quote-check")) {
        return jsonResponse({
          status: "ok",
          snapshotId: SNAPSHOT.id,
          checks: [{
            fixtureId: "fixture-1",
            status: "current",
            bookmaker: "Bet365",
            market: "h2h",
            selection: "Home",
            snapshotProbability: 0.5,
            liveProbability: 0.6,
            drift: 0.2,
            observedAt: "2027-10-24T14:00:00.000Z",
          }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    await renderCommander(container);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("QUOTE UNAVAILABLE");
    expect(container.textContent).toContain("invalid_quote_response");
    expect(container.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
  });
});

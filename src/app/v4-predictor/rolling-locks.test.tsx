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
  id: "snapshot-rolling",
  generatedAt: "2027-10-24T13:30:00.000Z",
  earliestKickoffAt: "2027-10-24T16:00:00.000Z",
  cutoffAt: "2027-10-24T15:00:00.000Z",
  locked: true,
  nextUpdateAt: null,
};

const overround = 1 / 2 + 1 / 3.5 + 1 / 4;
const probabilities = [1 / 2 / overround, 1 / 3.5 / overround, 1 / 4 / overround] as [number, number, number];
const market = {
  home: 2,
  draw: 3.5,
  away: 4,
  bookmaker: "Bet365",
  observedAt: "2027-10-24T13:00:00.000Z",
  timestampBasis: "client-observed-response",
  probabilities,
  overround,
};

function fixture(id: string, home: string, away: string, kickoffAt: string, locked: boolean) {
  return {
    fixtureId: id,
    kickoffAt,
    leagueSlug: "eng.1",
    home: { name: home, logo: null },
    away: { name: away, logo: null },
    state: "pre",
    actual: null,
    prediction: "2-1",
    category: "V8: NO-CHEAT ENSEMBLE",
    targetPts: 20,
    status: "ready",
    insufficientReason: null,
    v8: null,
    form: null,
    market,
    locked,
  };
}

const SLATE = {
  week: 8,
  engine: "v8",
  snapshot: SNAPSHOT,
  fixtures: [
    fixture("fixture-1", "Arsenal", "Chelsea", "2027-10-24T16:00:00.000Z", true),
    fixture("fixture-2", "Liverpool", "Everton", "2027-10-24T20:00:00.000Z", false),
  ],
};

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

let root: Root | null = null;
let nowMs = Date.parse("2027-10-24T15:30:00.000Z");
let quoteRequests: string[][] = [];

async function renderCommander(container: HTMLElement) {
  root = createRoot(container);
  await act(async () => {
    root!.render(<CommanderView />);
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  nowMs = Date.parse("2027-10-24T15:30:00.000Z");
  quoteRequests = [];
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/v8-predictor/auto")) return jsonResponse(SLATE);
    if (url.includes("/api/v8-predictor/quote-check")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { fixtureIds?: string[] };
      quoteRequests.push(body.fixtureIds ?? []);
      return jsonResponse({
        status: "ok",
        snapshotId: SNAPSHOT.id,
        checks: (body.fixtureIds ?? []).map((fixtureId) => ({
          fixtureId,
          status: "current",
          bookmaker: "Bet365",
          market: "h2h",
          selection: "Home",
          snapshotProbability: 0.5,
          liveProbability: 0.505,
          drift: 0.01,
          observedAt: "2027-10-24T14:00:00.000Z",
        })),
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
  vi.restoreAllMocks();
});

describe("MW19 rolling fixture locks", () => {
  it("freezes generation but keeps a later fixture actionable and guards an open sheet", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await renderCommander(container);

    expect(container.textContent).toContain("Snapshot generation frozen at 2027-10-24 15:00 UTC");
    expect(container.textContent).toContain("Next fixture locks in");
    expect(container.textContent).toContain("03:30:00");
    expect(quoteRequests).toEqual([["fixture-2"]]);

    const cards = container.querySelectorAll<HTMLElement>("li[data-tier]");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.dataset.locked).toBe("true");
    expect(cards[1]!.dataset.locked).toBeUndefined();
    const firstChange = cards[0]!.querySelector<HTMLButtonElement>('button[aria-label^="Change prediction"]');
    const secondChange = cards[1]!.querySelector<HTMLButtonElement>('button[aria-label^="Change prediction"]');
    expect(firstChange!.disabled).toBe(true);
    expect(secondChange!.disabled).toBe(false);

    await act(async () => {
      secondChange!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const option = [...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((button) => button.textContent === "0-0");
    expect(option).toBeDefined();
    expect(option!.disabled).toBe(false);

    // Simulate the cutoff passing after the sheet opened, without a reload or
    // a fresh render. The event-time guard must still reject the pick.
    nowMs = Date.parse("2027-10-24T19:00:00.000Z");
    await act(async () => {
      option!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(window.localStorage.getItem("v8.competition.overrides.v1.8")).toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});

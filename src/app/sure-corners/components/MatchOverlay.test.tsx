/* @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_ORACLE_FIELD_LIFECYCLE } from "../../_components/__fixtures__/oracleFieldLifecycle";
import MatchOverlay, { type SureCornerMatch } from "./MatchOverlay";

const match: SureCornerMatch = {
  fixtureId: "mock-corners-1",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  homeLogo: null,
  awayLogo: null,
  league: "Premier League",
  leagueSlug: "eng.1",
  leagueTier: 1,
  date: "2026-08-21T19:00:00.000Z",
  confidence: "HIGH",
  realStats: true,
  statsSource: "Oracle Academy",
  statsFieldLifecycle: MOCK_ORACLE_FIELD_LIFECYCLE,
  predictedCorners: { home: 6.2, away: 4.8, difference: 1.4, strongerTeam: "Arsenal" },
  markets: [{
    id: "corners-over-9",
    marketType: "Total Corners",
    name: "Total Corners Over 9.0",
    selection: "Over 9.0",
    line: 9,
    hitRate: 0.61,
    confidence: "MEDIUM",
    reason: "Mock local market payload",
  }],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("overlay must not fetch"))));
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

async function renderOverlay(overrides: Partial<SureCornerMatch> = {}): Promise<string> {
  await act(async () => {
    root?.render(createElement(MatchOverlay, {
      match: { ...match, ...overrides },
      now: Date.parse("2026-08-20T12:00:00.000Z"),
      onClose: vi.fn(),
    }));
    await Promise.resolve();
  });
  return container?.textContent ?? "";
}

describe("Sure Corners MatchOverlay source lifecycle", () => {
  it("renders sourced stats, conflict, exhausted, and deferred states from its mocked payload", async () => {
    await act(async () => {
      root?.render(createElement(MatchOverlay, {
        match,
        now: Date.parse("2026-08-20T12:00:00.000Z"),
        onClose: vi.fn(),
      }));
      await Promise.resolve();
    });

    const text = container?.textContent ?? "";
    expect(container?.querySelector('[role="dialog"]')).not.toBeNull();
    expect(text).toContain("Canonical stats source lifecycle");
    expect(text).toContain("1.45 xG");
    expect(text).toContain("Source: Oracle Academy");
    expect(text).toContain("Method: local_dataset");
    expect(text).toContain("1.45 xGA");
    expect(text).toContain("1.60 xGA");
    expect(text).toContain("N/A (All eligible sources exhausted)");
    expect(text).toContain("Pending (Time budget expired, enriching in background)");
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("NaN");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it.each([
    ["pending", "Result pending"],
    ["unverified", "Score unverified"],
  ])("hides a numeric 0-0 placeholder when the result is %s", async (actualResultStatus, label) => {
    const text = await renderOverlay({
      homeScore: 0,
      awayScore: 0,
      actualResultStatus,
    });

    expect(text).not.toContain("0 – 0");
    expect(text).toContain(label);
  });

  it("shows a provider-verified genuine 0-0 score", async () => {
    const text = await renderOverlay({
      homeScore: 0,
      awayScore: 0,
      actualResultStatus: "verified",
      actualResultSource: "espn-summary",
    });

    expect(text).toContain("0 – 0");
    expect(text).not.toContain("Score unverified");
  });
});

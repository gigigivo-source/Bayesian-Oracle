// @vitest-environment happy-dom

/**
 * Field-coverage regression.
 *
 * The bug this file exists to prevent is not a crash — it is silent data loss.
 * The Commander rewrite dropped status, crests, the actual result and the whole
 * dense column set, and nothing failed, because a view that renders three of
 * nine fields is perfectly valid TypeScript. Tests that assert "the page
 * renders" passed throughout.
 *
 * So these assert specific values, one per inventoried field, in *both* views.
 * If someone trims a column to make a card fit, this goes red.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

/** The shape the route returns, trimmed to one played and one upcoming game. */
const SLATE = {
  week: 11,
  fixtures: [
    {
      home: { name: "Man City", logo: "https://example.com/mci.png" },
      away: { name: "Fulham", logo: null },
      state: "post",
      actual: [1, 1],
      prediction: "2-1",
      category: "LOCK: Mid-Table Favourite",
      targetPts: 10,
      form: {
        home: {
          recent: ["W", "W", "D", "L", "W"],
          points: 10,
          ppg: 2,
          winless: 0,
          xgFor: 1.96,
          xgAgainst: 1.05,
        },
        away: {
          recent: ["L", "D", "L", "W", "L"],
          points: 4,
          ppg: 0.8,
          winless: 1,
          xgFor: 1.34,
          xgAgainst: 0.96,
        },
      },
      market: null,
    },
    {
      home: { name: "Arsenal", logo: null },
      away: { name: "Coventry", logo: null },
      state: "pre",
      actual: null,
      prediction: "2-0",
      category: "SNIPE: Home Fortress",
      targetPts: 20,
      form: {
        home: {
          recent: ["W", "W", "W", "W", "D"],
          points: 13,
          ppg: 2.6,
          winless: 0,
          xgFor: 2.4,
          xgAgainst: 0.7,
        },
        away: null,
      },
      market: null,
    },
  ],
};

const V8_SNAPSHOT = {
  id: "snapshot-field-coverage",
  generatedAt: "2027-10-24T13:30:00.000Z",
  earliestKickoffAt: "2027-10-24T16:00:00.000Z",
  cutoffAt: "2027-10-24T15:00:00.000Z",
  locked: false,
  nextUpdateAt: "2027-10-24T14:30:00.000Z",
};

const V8_MARKET = {
  home: 2.2,
  draw: 3.4,
  away: 3.1,
  bookmaker: "Bet365",
  observedAt: "2027-10-24T13:00:00.000Z",
  timestampBasis: "client-observed-response",
  probabilities: [0.4243156199677939, 0.2745571658615137, 0.30112721417069244],
  overround: 1 / 2.2 + 1 / 3.4 + 1 / 3.1,
};

const V8_SLATE = {
  ...SLATE,
  engine: "v8",
  snapshot: V8_SNAPSHOT,
  fixtures: SLATE.fixtures.map((row, index) => ({
    ...row,
    fixtureId: `field-fixture-${index + 1}`,
    kickoffAt: "2027-10-24T16:00:00.000Z",
    leagueSlug: "eng.1",
    market: V8_MARKET,
    category: "V8: NO-CHEAT ENSEMBLE",
    targetPts: 20,
    status: "ready",
    insufficientReason: null,
    v8: {
      expectedPoints: 12.5,
      outcomeProbability: 0.56,
      exactProbability: 0.2,
      homeMean: 1.4,
      awayMean: 0.8,
      ensembleWeight: 0.5,
    },
  })),
};

let root: Root | null = null;

/**
 * The views read the week from the URL, so they need `next/navigation`. The
 * real hooks require a mounted app-router context, which a component test does
 * not have; these stubs reproduce exactly the URL semantics the views rely on.
 */
let mockSearch = "?week=11";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: () => {}, push: () => {}, refresh: () => {} }),
  usePathname: () => "/v4-predictor",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

function stubFetch(payload: unknown = SLATE) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      // Only the bare endpoint derives a week; a `?week=` request wants the slate.
      if (url.endsWith("/api/v4-predictor/auto")) {
        return { ok: true, status: 200, json: async () => ({ week: 11 }) } as unknown as Response;
      }
      if (url.includes("/api/v8-predictor/auto")) {
        return { ok: true, status: 200, json: async () => payload === SLATE ? V8_SLATE : payload } as unknown as Response;
      }
      if (url.includes("/api/v8-predictor/quote-check")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { snapshotId?: string; fixtureIds?: string[] };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: "ok",
            snapshotId: body.snapshotId,
            checks: (body.fixtureIds ?? []).map((fixtureId) => ({
              fixtureId,
              status: "current",
              bookmaker: "Bet365",
              market: "h2h",
              selection: "Home",
              snapshotProbability: 0.5,
              liveProbability: 0.505,
              drift: 0.01,
              observedAt: "2027-10-24T13:45:00.000Z",
            })),
          }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => payload } as unknown as Response;
    }),
  );
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  stubFetch();
  mockSearch = "?week=11";
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function renderView(
  load: () => Promise<{ default?: unknown } & Record<string, unknown>>,
  exportName: string,
  props: Record<string, unknown> = {},
): Promise<HTMLElement> {
  const mod = await load();
  const Component = mod[exportName] as (props: Record<string, unknown>) => React.JSX.Element;
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<Component {...props} />);
  });
  // Let the slate fetch resolve and re-render.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

const text = (el: HTMLElement) => el.textContent ?? "";

/** Every assertion below names the field it protects. */
function assertCommonFields(container: HTMLElement, view: string) {
  const body = text(container);

  // Fixture identity
  expect(body, `${view}: home team`).toContain("Man City");
  expect(body, `${view}: away team`).toContain("Fulham");

  // Category / pick — the decision itself. Analytics is deliberately V4;
  // the default commander must be a V8 response, not a relabelled V4 slate.
  if (view === "commander") {
    expect(body, `${view}: category`).toContain("V8 Ensemble");
  } else {
    expect(body, `${view}: category`).toContain("Mid-Table Favourite");
    expect(body, `${view}: snipe category`).toContain("Home Fortress");
  }
  expect(body, `${view}: engine scoreline`).toContain("2-1");

  // Status badges: one played, one upcoming. Queried as elements rather than
  // matched in the body text, because adjacent text nodes concatenate and
  // "FTLOCK" would defeat a word-boundary regex.
  const badges = [...container.querySelectorAll("span")].map((el) => (el.textContent ?? "").trim());
  expect(badges, `${view}: FT badge`).toContain("FT");
  // "UPCOMING" is the original page's own label; PR #238 had shortened it to
  // "PRE", which is not a word the old dashboard ever used.
  expect(badges, `${view}: UPCOMING badge`).toContain("UPCOMING");

  // The actual result, which only exists for the played fixture
  expect(body, `${view}: actual result`).toMatch(/1[–-]1/);
}

describe("Analytics view — dense, every inventoried field", () => {
  it("renders status, actual result, points, form, PPG, xG and target points", async () => {
    const container = await renderView(
      () => import("./analytics/_components/AnalyticsView"),
      "AnalyticsView",
    );
    assertCommonFields(container, "analytics");
    const body = text(container);

    // Column headers exist for the restored fields.
    for (const header of ["Status", "Actual", "Form", "PPG", "xG", "Market"]) {
      expect(body, `analytics: header ${header}`).toContain(header);
    }

    // PPG for both sides of the played fixture: 2.00 / 0.80.
    expect(body, "analytics: home PPG").toContain("2.00");
    expect(body, "analytics: away PPG").toContain("0.80");

    // Real xG, formatted, not rounded away.
    expect(body, "analytics: xG").toContain("1.96");

    // Market is absent for a stated reason, not dropped silently.
    expect(container.innerHTML, "analytics: market reason").toContain("Market overlay disabled");

    // Points at stake per row: 20 for the Snipe, 10 for the Lock.
    expect(body, "analytics: snipe stake").toContain("20");
    expect(body, "analytics: lock stake").toContain("10");
  });

  it("restores the Scorecard panel and TOTAL SCORE banner", async () => {
    // Dropped in the Commander rebuild and missed by #238's column audit: the
    // original page's scorecard, its per-match miss reason, and its total.
    const container = await renderView(
      () => import("./analytics/_components/AnalyticsView"),
      "AnalyticsView",
    );
    const body = text(container);
    expect(container.querySelector('[data-testid="scorecard"]'), "analytics: scorecard").not.toBeNull();
    expect(body, "analytics: total banner").toMatch(/TOTAL SCORE: \d+ \/ \d+/);
    expect(body, "analytics: miss reason column").toContain("Miss Reason");
  });

  it("keeps the MW1–MW38 dropdown", async () => {
    const container = await renderView(
      () => import("./analytics/_components/AnalyticsView"),
      "AnalyticsView",
    );
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Select matchweek"]');
    expect(select, "analytics: dropdown present").not.toBeNull();
    expect(select!.options.length, "analytics: 38 weeks").toBe(38);
  });

  it("does not relabel a V8 response as legacy V4 Analytics", async () => {
    stubFetch({ ...SLATE, engine: "v8" });
    const container = await renderView(
      () => import("./analytics/_components/AnalyticsView"),
      "AnalyticsView",
    );
    expect(text(container)).toContain("Invalid V4 engine response");
    expect(text(container)).not.toContain("2-1");
  });

  it("suppresses stale overrides and scoring for an insufficient legacy row", async () => {
    window.localStorage.setItem(
      "v4.competition.overrides.v1.11",
      JSON.stringify({
        "Man City|Fulham": { scoreline: "9-9", reason: "stale override", at: 1 },
      }),
    );
    stubFetch({
      ...SLATE,
      fixtures: [{
        ...SLATE.fixtures[0],
        prediction: null,
        category: "LOCK: Unknown",
        targetPts: 0,
      }],
    });
    const container = await renderView(
      () => import("./analytics/_components/AnalyticsView"),
      "AnalyticsView",
    );
    const body = text(container);
    expect(body).toContain("DATA INSUFFICIENT");
    expect(body).toContain("No pick");
    expect(body).not.toContain("9-9");
    expect(body).not.toContain("TOTAL SCORE");
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Change")).toBe(false);
  });
});

describe("Commander view — minimal, but nothing deleted", () => {
  it("renders status, actual result and crests on the card", async () => {
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    assertCommonFields(container, "commander");

    // Crest for the side that has one; initials fallback for the side that does not.
    const img = container.querySelector<HTMLImageElement>('img[alt*="Man City"]');
    expect(img, "commander: crest img").not.toBeNull();
    expect(img!.getAttribute("src"), "commander: crest src").toBe("https://example.com/mci.png");
    // Fulham is a single word, so `TeamBadge` falls back to one initial.
    const initials = [...container.querySelectorAll("span")].map((el) => (el.textContent ?? "").trim());
    expect(initials, "commander: initials fallback").toContain("F");
  });

  it("restores the Scorecard under the cards", async () => {
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    const body = text(container);
    expect(container.querySelector('[data-testid="scorecard"]'), "commander: scorecard").not.toBeNull();
    expect(body, "commander: total banner").toMatch(/TOTAL SCORE: \d+ \/ \d+/);
  });

  it("keeps the MW1–MW38 dropdown", async () => {
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Select matchweek"]');
    expect(select, "commander: dropdown present").not.toBeNull();
    expect(select!.options.length, "commander: 38 weeks").toBe(38);
  });

  it("rejects a non-V8 response instead of relabelling another engine's pick", async () => {
    stubFetch({ ...SLATE, engine: "v4" });
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    expect(text(container)).toContain("V8 engine unavailable");
    expect(text(container)).not.toContain("2-1");
  });

  it("carries legacy form and xG into the V4 override sheet", async () => {
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
      { model: "v4" },
    );

    // Open the sheet on the first card — the gesture a user makes before
    // overriding a pick.
    const card = container.querySelector<HTMLElement>('[data-tier] button, [data-tier] [role="button"]')
      ?? container.querySelector<HTMLElement>("li[data-tier] button");
    expect(card, "commander: card control").not.toBeNull();
    await act(async () => {
      card!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const body = text(container);
    expect(body, "sheet: evidence heading").toContain("Evidence");
    expect(body, "sheet: pts at stake").toMatch(/pts at stake/);
    // The form string and the xG pair are visible in the sheet.
    expect(body, "sheet: form string").toContain("WWD");
    expect(body, "sheet: xG").toContain("1.96");
    // And the absence of market data is explained, not ignored.
    expect(body, "sheet: market reason").toContain("Market odds are not shown");
  });

  it("shows V8 causal and same-book market evidence instead of the legacy disabled overlay", async () => {
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    const card = container.querySelector<HTMLElement>("li[data-tier] button");
    expect(card).not.toBeNull();
    await act(async () => {
      card!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const body = text(container);
    expect(body).toContain("V8 causal evidence");
    expect(body).toContain("Ten pre-match team observations");
    expect(body).toContain("Market: Bet365");
    expect(body).not.toContain("Market odds are not shown");
  });

  it("rejects a SuperSport fallback row inside a V8 response", async () => {
    stubFetch({
      ...V8_SLATE,
      fixtures: [{
        ...V8_SLATE.fixtures[0],
        source: "supersport-causal-csv",
        category: "SUPERSPORT: CAUSAL CSV EP",
      }],
    });
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    expect(text(container)).toContain("V8 fallback unavailable");
    expect(text(container)).not.toContain("2-1");
  });

  it("describes an unlocked snapshot as generated rather than locked", async () => {
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    expect(text(container)).toContain("Snapshot generated at 2027-10-24 13:30 UTC");
    expect(text(container)).not.toContain("Predictions locked at");
  });

  it("rejects a V8 response without its causal snapshot", async () => {
    stubFetch({ ...V8_SLATE, snapshot: null });
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    expect(text(container)).toContain("V8 causal snapshot unavailable");
    expect(text(container)).not.toContain("2-1");
  });

  it("marks a ready row without fixture identity as quote unavailable", async () => {
    const row = { ...V8_SLATE.fixtures[0], fixtureId: undefined };
    stubFetch({ ...V8_SLATE, fixtures: [row] });
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    expect(text(container)).toContain("QUOTE UNAVAILABLE");
    expect(text(container)).toContain("fixture_identity_unavailable");
    expect(container.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
  });

  it("turns a ready V8 row with missing market provenance into no pick", async () => {
    stubFetch({
      ...V8_SLATE,
      fixtures: [{ ...V8_SLATE.fixtures[0], market: null }],
    });
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    const body = text(container);
    expect(body).toContain("DATA INSUFFICIENT");
    expect(body).toContain("No pick");
    expect(body).not.toContain("2-1");
    expect(container.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
  });

  it("trusts a ready V8 row with null form even when market odds are present", async () => {
    stubFetch({
      ...V8_SLATE,
      fixtures: [{
        ...V8_SLATE.fixtures[0],
        state: "pre",
        actual: null,
        category: "V8: DATA INSUFFICIENT",
        form: { home: null, away: null },
        market: V8_MARKET,
      }],
    });
    const container = await renderView(
      () => import("./_components/CommanderView"),
      "CommanderView",
    );
    const body = text(container);
    expect(body).toContain("2-1");
    expect(body).toContain("V8 Ensemble");
    expect(body).toContain("20 pts");
    expect(body).not.toContain("No pick");
    expect(body).not.toMatch(/data insufficient/i);
    expect(body).not.toContain("required causal features");
  });
});

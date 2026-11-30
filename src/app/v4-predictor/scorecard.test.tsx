// @vitest-environment happy-dom

/**
 * Scorecard — the feature PR #238 missed.
 *
 * #238 restored the *columns* (actual result, points, xG) and stopped there. The
 * original page also had a Scorecard panel with a per-match miss reason and a
 * `TOTAL SCORE: n / N` banner. Those were genuinely missing, and this file is
 * what keeps them from disappearing again.
 *
 * It also pins the scoring rule, because #238 shipped a cell that scaled points
 * by the row's stake — full for an exact hit, half for the right outcome. That
 * is not how `calculateScore` works: it pays a flat 20 / 10 / 0 regardless of
 * tier. The assertions below fail on the old arithmetic.
 */

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Scorecard } from "./_components/Scorecard";
import type { SlateRow } from "./_components/useSlate";

let root: Root | null = null;

function row(over: Partial<SlateRow>): SlateRow {
  return {
    home: "Arsenal",
    away: "Coventry",
    homeLogo: null,
    awayLogo: null,
    category: "LOCK: Standard Home",
    prediction: "2-0",
    state: "pre",
    actual: null,
    targetPts: 10,
    reviewReason: null,
    form: null,
    market: null,
    ...over,
  };
}

async function render(rows: SlateRow[]): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<Scorecard rows={rows} />);
  });
  return container;
}

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  document.body.innerHTML = "";
});

const text = (el: HTMLElement) => el.textContent ?? "";

describe("Scorecard", () => {
  it("renders nothing before any fixture has been played", async () => {
    // A slate of unplayed matches has no score. Showing "0 / 200" would claim a
    // zero result that has not happened yet.
    const container = await render([row({}), row({ home: "Hull", away: "Everton" })]);
    expect(container.querySelector('[data-testid="scorecard"]')).toBeNull();
  });

  it("pays a flat 20 for an exact scoreline, whatever the tier", async () => {
    // A LOCK whose stake is 10 still earns 20 for nailing the exact line.
    const container = await render([
      row({ state: "post", actual: [2, 0], targetPts: 10, category: "LOCK: Standard Home" }),
    ]);
    const body = text(container);
    expect(body).toContain("TOTAL SCORE: 20 / 20");
    expect(body).toContain("🎯 20 pts");
  });

  it("pays 10 for the right outcome and flags wrong score", async () => {
    const container = await render([row({ state: "post", actual: [3, 1] })]);
    const body = text(container);
    expect(body).toContain("TOTAL SCORE: 10 / 20");
    expect(body).toContain("✅ 10 pts");
    expect(body).toContain("Wrong Score");
  });

  it("pays 0 for the wrong outcome and flags wrong outcome", async () => {
    const container = await render([row({ state: "post", actual: [0, 2] })]);
    const body = text(container);
    expect(body).toContain("TOTAL SCORE: 0 / 20");
    expect(body).toContain("❌");
    expect(body).toContain("Wrong Outcome");
  });

  it("counts only played fixtures toward the total, not the whole slate", async () => {
    // Two played (20 + 10) and two still to come — the pending ones must not
    // appear as zeros in the total.
    const container = await render([
      row({ state: "post", actual: [2, 0] }),
      row({ home: "Hull", away: "Everton", state: "post", actual: [1, 0], prediction: "2-0" }),
      row({ home: "Chelsea", away: "Spurs" }),
      row({ home: "Fulham", away: "Brentford" }),
    ]);
    const body = text(container);
    expect(body).toContain("TOTAL SCORE: 30 / 80");
    expect(body).toContain("2 of 4 played");
  });

  it("shows the em-dash miss reason for a hit, not a false miss", async () => {
    const container = await render([row({ state: "post", actual: [2, 0] })]);
    const reasons = [...container.querySelectorAll("td")].map((td) => text(td));
    // The last column of the only row.
    expect(reasons[reasons.length - 1]).toBe("—");
  });
});

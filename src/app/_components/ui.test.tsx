// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Market } from "@/lib/engine/types";
import { ConfidenceBar, MarketTable, TeamBadge } from "./ui";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseMarket: Market = {
  id: "epl-goals-over-2-5",
  name: "Total Goals Over 2.5",
  family: "Goals",
  selection: "Over 2.5",
  hitRate: 0.72,
  ciLower: 0.61,
  ciUpper: 0.81,
  ciWidth: 0.2,
  fairOddsBest: 1.23,
  fairOddsWorst: 1.64,
  mqs: 7.2,
  grade: "B",
  confidence: "MEDIUM",
  disagreementIndex: 0.03,
  rejected: false,
  niche: false,
};

describe("TeamBadge image rendering", () => {
  it("renders a resolved provider crest URL as the team's image source", () => {
    const html = renderToStaticMarkup(createElement(TeamBadge, {
      logo: "https://r2.thesportsdb.com/badges/arsenal.png",
      name: "Arsenal FC",
    }));

    expect(html).toContain('src="https://r2.thesportsdb.com/badges/arsenal.png"');
    expect(html).toContain('alt="Arsenal FC"');
  });

  it("shows team initials after a non-null crest URL fails to load", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(TeamBadge, {
        logo: "https://images.example.test/arsenal.png",
        name: "Arsenal FC",
      }));
    });

    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    await act(async () => {
      image?.dispatchEvent(new Event("error"));
    });

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("AF");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

describe("null-safe numeric UI formatting", () => {
  it("renders missing probability data without leaking NaN or Infinity", () => {
    const html = renderToStaticMarkup(createElement(ConfidenceBar, {
      value: Number.NaN,
      lower: 0.8,
      upper: Number.POSITIVE_INFINITY,
    }));

    expect(html).toContain("Insufficient Data");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("Infinity");
  });

  it("clamps finite probabilities and omits an invalid confidence interval", () => {
    const html = renderToStaticMarkup(createElement(ConfidenceBar, {
      value: 1.4,
      lower: 0.9,
      upper: 0.2,
    }));

    expect(html).toContain("100.0%");
    expect(html).not.toContain(" ± ");
    expect(html).not.toContain("NaN");
  });
});

describe("MarketTable null-safe rendering", () => {
  it("keeps the pick visible and formats absent numeric fields as Insufficient Data", () => {
    // API JSON can be stale or malformed even though the canonical TypeScript
    // contract is numeric; exercise that runtime boundary deliberately.
    const partialMarket = {
      ...baseMarket,
      hitRate: null,
      fairOddsWorst: null,
      mqs: null,
      disagreementIndex: null,
    } as unknown as Market;

    const html = renderToStaticMarkup(createElement(MarketTable, {
      markets: [partialMarket],
      showDeepExplanation: true,
    }));

    expect(html).toContain("Total Goals Over 2.5");
    expect(html).toContain("Over 2.5");
    expect(html).toContain("Insufficient Data");
    expect(html).not.toContain("NaN");
  });

  it("renders a clear empty state when there are no picks", () => {
    const html = renderToStaticMarkup(createElement(MarketTable, { markets: [] }));

    expect(html).toContain("Insufficient Data");
    expect(html).toContain("no eligible markets");
  });
});

// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommanderCard } from "./_components/CommanderCard";
import type { SuperSportEpDiagnostics } from "@/lib/supersport-predictor";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

function card(overrides: Partial<Parameters<typeof CommanderCard>[0]> = {}) {
  return (
    <ul>
      <CommanderCard
        index={0}
        model="v8"
        home="Arsenal"
        away="Chelsea"
        homeLogo={null}
        awayLogo={null}
        state="pre"
        actual={null}
        category="V8: NO-CHEAT ENSEMBLE"
        engineLine="2-1"
        status="ready"
        insufficientReason={null}
        v8={null}
        reviewReason={null}
        override={null}
        onChange={vi.fn()}
        onRevert={vi.fn()}
        {...overrides}
      />
    </ul>
  );
}

async function render(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(element));
  return container;
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("V8 CommanderCard", () => {
  it("shows model expected points and outcome probability for a ready pick", async () => {
    const container = await render(card({
      v8: {
        expectedPoints: 12.5,
        outcomeProbability: 0.56,
        exactProbability: 0.21,
        homeMean: 1.4,
        awayMean: 0.8,
        ensembleWeight: 0.5,
      },
    }));
    expect(container.textContent).toContain("Expected pts 12.50");
    expect(container.textContent).toContain("P(outcome) 56.0%");
    expect(container.querySelector('button[aria-label^="Change prediction"]')).not.toBeNull();
  });

  it("shows data insufficient with no scoreline, points, or override action", async () => {
    const container = await render(card({
      category: "V8: DATA INSUFFICIENT",
      engineLine: "DATA INSUFFICIENT",
      status: "data_insufficient",
      insufficientReason: "input_unavailable",
    }));
    expect(container.textContent).toContain("DATA INSUFFICIENT");
    expect(container.textContent).toContain("Data insufficient");
    expect(container.textContent).toContain("No pick");
    expect(container.textContent).not.toContain("20 pts");
    expect(container.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
  });

  it("labels a causal CSV SuperSport pick without calling it V8 or a value bet", async () => {
    const container = await render(card({
      category: "SUPERSPORT: CAUSAL CSV EP",
      source: "supersport-causal-csv",
      superSport: {
        expectedPoints: 11.2,
        outcomeProbability: 0.6,
        exactProbability: 0.12,
        homeMean: 1.3,
        awayMean: 0.9,
        provenance: {} as SuperSportEpDiagnostics["provenance"],
      },
    }));
    expect(container.textContent).toContain("SUPERSPORT EP");
    expect(container.textContent).toContain("20 pts");
    expect(container.textContent).toContain("EP 11.20");
    expect(container.textContent).toContain("causal CSV");
    expect(container.textContent).not.toContain("V8 ENSEMBLE");
    expect(container.textContent).not.toContain("Value Bet");
  });

  it("requires a live quote before exposing the normal change action", async () => {
    const container = await render(card({ quoteRequired: true }));
    expect(container.textContent).toContain("CHECK QUOTE");
    expect(container.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
    expect(container.querySelector("button")?.textContent).toBe("Check quote");
  });

  it("keeps a checking quote out of the ready point total and change action", async () => {
    const container = await render(card({ quoteRequired: true, quoteChecking: true }));
    expect(container.textContent).toContain("CHECKING QUOTE");
    expect(container.textContent).toContain("0 pts");
    expect(container.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
  });

  it("marks stale and unavailable quotes as not ready without changing the pick", async () => {
    const stale = await render(card({
      quoteRequired: true,
      quote: { fixtureId: "fixture-1", status: "stale", drift: 0.2 },
    }));
    expect(stale.textContent).toContain("STALE");
    expect(stale.textContent).toContain("0 pts");
    expect(stale.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
    await act(async () => root!.unmount());
    root = null;

    const unavailable = await render(card({
      quoteRequired: true,
      quote: { fixtureId: "fixture-1", status: "quote_unavailable", reason: "missing_quote" },
    }));
    expect(unavailable.textContent).toContain("QUOTE UNAVAILABLE");
    expect(unavailable.querySelector('button[aria-label^="Change prediction"]')).toBeNull();
  });

  it("allows the normal change action only for a current quote", async () => {
    const container = await render(card({
      quoteRequired: true,
      quote: { fixtureId: "fixture-1", status: "current", drift: 0.01 },
    }));
    expect(container.querySelector('button[aria-label^="Change prediction"]')).not.toBeNull();
  });

  it("shows provider failure as unavailable rather than missing causal data", async () => {
    const container = await render(card({
      category: "SUPERSPORT: UNAVAILABLE",
      source: "supersport-causal-csv",
      engineLine: "UNAVAILABLE",
      status: "unavailable",
      insufficientReason: "fallback_unavailable",
      superSport: {
        status: "unavailable",
        reason: "fallback_unavailable",
        reasons: ["offline"],
        provenance: null,
      },
    }));
    expect(container.textContent).toContain("UNAVAILABLE");
    expect(container.textContent).toContain("Data unavailable");
    expect(container.textContent).toContain("No pick");
    expect(container.textContent).not.toContain("20 pts");
  });
  it("shows N/A when a quote is unavailable instead of inventing zero drift", async () => {
    const container = await render(card({
      quoteRequired: true,
      quote: {
        fixtureId: "fixture-1",
        status: "quote_unavailable",
        reason: "no_comparable_previous_quote",
      },
    }));
    expect(container.textContent).toContain("Same-book quote drift N/A");
    expect(container.textContent).not.toContain("Same-book quote drift 0.0%");
  });

  it("keeps a valid numeric zero drift visible as 0.0%", async () => {
    const container = await render(card({
      quoteRequired: true,
      quote: { fixtureId: "fixture-1", status: "current", drift: 0 },
    }));
    expect(container.textContent).toContain("Same-book quote drift 0.0%");
  });

  it("disables the change action only for a locked fixture", async () => {
    const container = await render(card({
      quoteRequired: true,
      cutoffAt: "2027-10-24T15:00:00.000Z",
      locked: true,
      quote: { fixtureId: "fixture-1", status: "current", drift: 0 },
    }));
    expect(container.textContent).toContain("LOCKED");
    const change = container.querySelector<HTMLButtonElement>('button[aria-label^="Change prediction"]');
    expect(change).not.toBeNull();
    expect(change!.disabled).toBe(true);
    expect(container.querySelector("button")?.textContent).not.toBe("Check quote");
  });

  it("leaves Change enabled for an unlocked fixture with a current quote", async () => {
    const container = await render(card({
      quoteRequired: true,
      cutoffAt: "2027-10-24T19:00:00.000Z",
      locked: false,
      quote: { fixtureId: "fixture-1", status: "current", drift: 0 },
    }));
    const change = container.querySelector<HTMLButtonElement>('button[aria-label^="Change prediction"]');
    expect(change).not.toBeNull();
    expect(change!.disabled).toBe(false);
  });
});

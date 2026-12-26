// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommanderCard } from "./_components/CommanderCard";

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
});

/* @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CanonicalFixtureFieldStates } from "@/lib/data/oracleContract";
import { MOCK_ORACLE_FIELD_LIFECYCLE } from "./__fixtures__/oracleFieldLifecycle";
import { OracleFieldLifecyclePanel } from "./OracleFieldLifecyclePanel";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe("OracleFieldLifecyclePanel", () => {
  it("renders all four final lifecycle states and exposes observation provenance", () => {
    act(() => {
      root?.render(createElement(OracleFieldLifecyclePanel, { fields: MOCK_ORACLE_FIELD_LIFECYCLE }));
    });

    const text = container?.textContent ?? "";
    expect(text).toContain("Observed");
    expect(text).toContain("1.45 xG");
    expect(text).toContain("Source: Oracle Academy");
    expect(text).toContain("Method: local_dataset");
    expect(text).toContain("Conflicting");
    expect(text).toContain("1.45 xGA");
    expect(text).toContain("1.60 xGA");
    expect(container?.querySelector('[aria-label="versus"]')).not.toBeNull();
    expect(text).toContain("Source: API-Football");
    expect(text).toContain("Source: Understat");
    expect(text).toContain("N/A (All eligible sources exhausted)");
    expect(text).toContain("Pending (Time budget expired, enriching in background)");
    expect(text).toContain("Pending sources: StatsBomb");
    expect(text).toContain("API-Football: provider-no-data");
    expect(text).toContain("StatsBomb: provider-no-data");
    expect(text).toContain("Measurement basis");
    expect(text).toContain("historical_average");
    expect(text).toContain("rolling_average");
    expect(text).toContain("Sample size");
    expect(text).toContain("3");
    expect(text).toContain("5");
    expect(text).toContain("6");

    const rows = Array.from(container?.querySelectorAll<HTMLElement>("[data-testid='oracle-field-state-row']") ?? []);
    expect(rows.map((row) => row.dataset.status)).toEqual([
      "observed",
      "conflicting",
      "deferred",
      "exhausted",
    ]);
    expect(rows.every((row) => (row.textContent ?? "").trim().length > 0)).toBe(true);
    expect(container?.querySelectorAll("details summary").length).toBeGreaterThanOrEqual(3);
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("NaN");
  });

  it("labels the field lifecycle as a cached snapshot when a refresh is still pending", () => {
    act(() => {
      root?.render(createElement(OracleFieldLifecyclePanel, {
        fields: MOCK_ORACLE_FIELD_LIFECYCLE,
        cachedSnapshot: true,
        refreshStatus: "deferred",
      }));
    });

    expect(container?.textContent).toContain("Canonical stats source lifecycle · cached snapshot");
    expect(container?.textContent).toContain("Cached field trace · latest refresh deferred");
  });

  it("shows an explicit unknown-state message rather than an empty panel", () => {
    act(() => {
      root?.render(createElement(OracleFieldLifecyclePanel, { fields: {} }));
    });

    expect(container?.textContent).toContain(
      "No canonical field states were reported for this match; source availability is unknown, not exhausted.",
    );
    expect(container?.querySelectorAll("[data-testid='oracle-field-state-row']")).toHaveLength(0);
  });

  it("does not crash or leave a blank row if an observed payload has no renderable observation", () => {
    const malformed = {
      team_xG: {
        status: "observed",
        metric: "team_xG",
        observations: [],
        failures: [],
        pending_source_names: [],
      },
    } as unknown as CanonicalFixtureFieldStates;

    act(() => {
      root?.render(createElement(OracleFieldLifecyclePanel, { fields: malformed }));
    });

    const row = container?.querySelector<HTMLElement>("[data-testid='oracle-field-state-row']");
    expect(row?.textContent).toContain("Observed (no renderable value was supplied)");
    expect((row?.textContent ?? "").trim().length).toBeGreaterThan(0);
    expect(container?.textContent).not.toContain("undefined");
  });

  it("renders a sourced value with safe fallback labels when provenance is malformed", () => {
    const malformed = {
      team_xG: {
        status: "observed",
        metric: "team_xG",
        observations: [{
          metric: "team_xG",
          value: 1.2,
          unit: "goals",
          measurement_basis: "match_observation",
          subject: {
            entity_type: "team",
            canonical_team_id: "team:home",
            canonical_competition_id: "competition:mock",
            canonical_event_id: "event:mock",
            home_away_orientation: "home",
          },
        }],
        failures: [],
        pending_source_names: [],
      },
    } as unknown as CanonicalFixtureFieldStates;

    act(() => {
      root?.render(createElement(OracleFieldLifecyclePanel, { fields: malformed }));
    });

    const row = container?.querySelector<HTMLElement>("[data-testid='oracle-field-state-row']");
    expect(row?.textContent).toContain("1.20 xG");
    expect(row?.textContent).toContain("Source: Unattributed");
    expect(row?.textContent).not.toContain("Source: Not reported");
    expect(row?.textContent).toContain("Method: Not reported");
    expect((row?.textContent ?? "").trim().length).toBeGreaterThan(0);
    expect(container?.textContent).not.toContain("undefined");
  });
});

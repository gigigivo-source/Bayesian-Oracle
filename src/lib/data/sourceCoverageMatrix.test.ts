// ĞIGI GIVØ — SOURCE_COVERAGE_MATRIX ↔ code audit (Phase 2, Fix C).
//
// docs/SOURCE_COVERAGE_MATRIX.md is the operator-facing contract for which
// providers exist, which keys enable them, and which stats they can fill.
// This suite fails when doc and code drift apart, and — the cross-phase
// contract with the Market Registry (Phase 1) — when any stat the settlement
// kernel declares in `requiredStats` has no registered capable provider:
// a settle-able stat without a provider is a future no-data VOID.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REGISTERED_SOURCES, SOURCE_CAPABILITIES, STAT_SOURCES } from "./sources";
import { MARKET_REGISTRY } from "@/lib/engine/registry";
import type { StatField, StatSourceName } from "./types";

const DOC = readFileSync("docs/SOURCE_COVERAGE_MATRIX.md", "utf8");

/** The five key-gated providers named in the Fix C scope. */
const KEYED_PROVIDERS: Array<{ name: string; file: string; envKeys: string[] }> = [
  {
    name: "API-Football",
    file: "src/lib/data/sources/apiFootball.ts",
    envKeys: ["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"],
  },
  {
    name: "Highlightly",
    file: "src/lib/data/sources/highlightly.ts",
    envKeys: ["HIGHLIGHTLY_KEY"],
  },
  {
    name: "StrikerAPI",
    file: "src/lib/data/sources/strikerApi.ts",
    envKeys: ["STRIKER_API_KEY", "STRIKERAPI_API_KEY", "STRIKERAPI_KEY", "STRIKER_API_TOKEN"],
  },
  {
    name: "PitchAPI",
    file: "src/lib/data/sources/pitchApi.ts",
    envKeys: ["PITCH_API_KEY"],
  },
  {
    name: "datafc",
    file: "src/lib/data/sources/datafc.ts",
    envKeys: ["DATAFCC_ENDPOINT"],
  },
];

describe("SOURCE_COVERAGE_MATRIX ↔ canonical registry", () => {
  it("registers every key-gated provider with non-empty capabilities", () => {
    for (const provider of KEYED_PROVIDERS) {
      expect(REGISTERED_SOURCES, `${provider.name} must be registered`).toContain(provider.name);
      const capabilities = SOURCE_CAPABILITIES[provider.name as StatSourceName] ?? [];
      expect(capabilities.length, `${provider.name} must declare capabilities`).toBeGreaterThan(0);
      expect(DOC, `matrix must contain a row for ${provider.name}`).toContain(provider.name);
    }
  });

  it("documents every environment key the keyed handlers read", () => {
    for (const provider of KEYED_PROVIDERS) {
      const source = readFileSync(provider.file, "utf8");
      for (const key of provider.envKeys) {
        expect(source, `${provider.file} must read ${key}`).toContain(key);
        expect(DOC, `matrix must document ${key}`).toContain(key);
      }
    }
  });

  it("keeps every registered canonical source named in the matrix", () => {
    for (const name of REGISTERED_SOURCES) {
      expect(DOC, `matrix is missing registered source ${name}`).toContain(name);
    }
  });

  it("declares environment requirements in the source catalog for the keyed five", async () => {
    const { ORACLE_SOURCE_CATALOG } = await import("./oracleSourceCatalog");
    for (const provider of KEYED_PROVIDERS) {
      const entry = ORACLE_SOURCE_CATALOG.find((s) => s.name === provider.name);
      expect(entry, `${provider.name} missing from the oracle source catalog`).toBeDefined();
      expect(entry!.integration_status, provider.name).toBe("canonical-handler");
      expect(entry!.code_refs.join(" ")).toContain(provider.file.replace("src/lib/data/", ""));
    }
  });
});

// ─── Cross-phase contract: registry inputs ↔ provider capabilities ────────────

/** Phase-1 registry input → canonical StatField. Event-feed inputs are exempt. */
const REGISTRY_STAT_TO_FIELD: Record<string, StatField> = {
  corners: "corners",
  yellowCards: "yellowCards",
  redCards: "redCards",
  shots: "shots",
  shotsOnTarget: "shotsOnTarget",
  fouls: "fouls",
  offsides: "offsides",
  saves: "saves",
  throwIns: "throwIns",
  goalKicks: "goalKicks",
  possession: "possession",
  penalties: "penalties",
  interceptions: "interceptions",
  dribbles: "dribbling",
  aerials: "aerialBattlesWon",
};

/** Inputs settled from the event timeline, not from a stats provider. */
const EVENT_FEED_INPUTS = new Set(["goalEvents", "halfGoals"]);

/**
 * Fields Visionary-approved onto an explicit thin-provider allowlist
 * (decision 2026-12-20): they keep the ≥1 floor below but are exempt from
 * the ≥2 redundancy rule, with the reason recorded here so the exemption
 * cannot silently outlive its rationale.
 *
 * Both fields resolve through API-Football (key-gated) + StatsBomb
 * (league-gated to the top five — see LEAGUE_COMPETITIONS in statsbomb.ts).
 * Outside those gates a finished match effectively depends on ONE provider,
 * and the deliberately-deregistered FBref/TheSportsDB normalizers stay
 * disabled until a later review re-opens that decision. The settlement-side
 * mitigations are the forced re-walk + coverage diagnostics in
 * settlement/results.ts.
 */
const THIN_FIELD_ALLOWLIST: Readonly<Record<string, string>> = {
  goalKicks: "API-Football (key) + StatsBomb (top-five leagues only); ESPN does not report goal kicks — single effective provider elsewhere.",
  penalties: "API-Football (key) + StatsBomb (top-five leagues only); single effective provider outside the gated leagues.",
};

describe("Market Registry ↔ provider coverage (no settle-able stat without a source)", () => {
  it("maps every declared registry input to a canonical stat field", () => {
    for (const definition of MARKET_REGISTRY) {
      for (const input of definition.requiredStats) {
        if (EVENT_FEED_INPUTS.has(input)) continue;
        expect(
          REGISTRY_STAT_TO_FIELD[input],
          `registry entry ${definition.id} declares unmapped input "${input}"`,
        ).toBeDefined();
      }
    }
  });

  it("has at least one registered provider capable of every registry stat input", () => {
    const uncovered: string[] = [];
    for (const definition of MARKET_REGISTRY) {
      for (const input of definition.requiredStats) {
        if (EVENT_FEED_INPUTS.has(input)) continue;
        const field = REGISTRY_STAT_TO_FIELD[input];
        const providers = field ? STAT_SOURCES[field] ?? [] : [];
        if (providers.length === 0) {
          uncovered.push(`${definition.id}:${input}`);
        }
      }
    }
    expect(
      uncovered,
      `stats with zero registered providers (future no-data VOIDs): ${uncovered.join(", ")}`,
    ).toEqual([]);
  });

  it("covers both card fields the unified cards definition reads", () => {
    expect(STAT_SOURCES.yellowCards?.length ?? 0).toBeGreaterThan(0);
    expect(STAT_SOURCES.redCards?.length ?? 0).toBeGreaterThan(0);
  });

  it("has at least two registered providers for every registry stat input (or an allowlist entry)", () => {
    const violations: string[] = [];
    for (const definition of MARKET_REGISTRY) {
      for (const input of definition.requiredStats) {
        if (EVENT_FEED_INPUTS.has(input)) continue;
        const field = REGISTRY_STAT_TO_FIELD[input];
        const providers = field ? STAT_SOURCES[field] ?? [] : [];
        // Allowlisted thin fields keep a hard ≥1 floor; everything else needs
        // real redundancy so one provider outage cannot strand a market.
        const required = input in THIN_FIELD_ALLOWLIST ? 1 : 2;
        if (providers.length < required) {
          violations.push(
            `${definition.id}:${input} → ${providers.length} provider(s) ` +
            `[${providers.join(", ") || "none"}] (requires ${required})`,
          );
        }
      }
    }
    expect(
      violations,
      `registry stats below the provider-redundancy floor: ${violations.join("; ")}`,
    ).toEqual([]);
  });

  it("keeps every allowlisted thin field a real, mapped registry input with at least one provider", () => {
    for (const [input, rationale] of Object.entries(THIN_FIELD_ALLOWLIST)) {
      expect(EVENT_FEED_INPUTS.has(input), `${input} must be a stats input`).toBe(false);
      const field = REGISTRY_STAT_TO_FIELD[input];
      expect(field, `${input} must map to a canonical field`).toBeDefined();
      expect((STAT_SOURCES[field!] ?? []).length, `${input} must keep ≥1 provider`).toBeGreaterThanOrEqual(1);
      // The exemption must stay documented — no bare entries.
      expect(rationale.length, `${input} needs its rationale recorded`).toBeGreaterThan(40);
      // And the field must still be demanded by at least one live market.
      expect(
        MARKET_REGISTRY.some((d) => d.requiredStats.some((s) => s === input)),
        `${input} allowlist entry is stale — no registry entry requires it`,
      ).toBe(true);
    }
  });
});

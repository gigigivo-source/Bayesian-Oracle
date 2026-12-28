#!/usr/bin/env node
/**
 * Diagnostic-only V8 fixture eligibility ledger.
 *
 * This command deliberately does not fit a model, select ridge parameters, or
 * score predictions. It reuses the archived row-preparation path so the ledger
 * describes the same fixtures that the V8 exam would score or skip.
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
  parseV8Archive,
  prepareV8Rows,
  type V8FixtureLedgerEntry,
} from "../src/lib/backtest/v8Archive";
import { V8_PROTOCOL_VERSION } from "../src/lib/backtest/v8Protocol";

interface Arguments {
  holdoutArchive: string | null;
  jsonOut: string | null;
  referenceArchive: string | null;
  help: boolean;
}

function optionValue(args: readonly string[], name: string): string | null {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? null;
}

function parseArguments(argv: string[]): Arguments {
  for (const arg of argv) {
    if (!["--help", "-h"].includes(arg) &&
        !arg.startsWith("--holdout-archive=") &&
        !arg.startsWith("--json-out=") &&
        !arg.startsWith("--reference-archive=")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    holdoutArchive: optionValue(argv, "holdout-archive"),
    jsonOut: optionValue(argv, "json-out"),
    referenceArchive: optionValue(argv, "reference-archive"),
    help: argv.includes("--help") || argv.includes("-h"),
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === left.length && rightSet.size === right.length &&
    leftSet.size === rightSet.size && [...leftSet].every((id) => rightSet.has(id));
}

function only(left: Iterable<string>, right: ReadonlySet<string>): string[] {
  return [...left].filter((id) => !right.has(id)).sort();
}

function skippedIds(entries: readonly V8FixtureLedgerEntry[]): string[] {
  return entries.filter((entry) => entry.status === "skipped").map((entry) => entry.id);
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: npx tsx scripts/v8-fixture-ledger.ts --holdout-archive=PATH --json-out=PATH [--reference-archive=PATH]");
    return;
  }
  if (!args.holdoutArchive || !args.jsonOut) {
    throw new Error("--holdout-archive and --json-out are required.");
  }

  const holdoutBytes = await readFile(args.holdoutArchive);
  const holdoutArchive = parseV8Archive(holdoutBytes, "holdout");
  const holdout = prepareV8Rows(
    holdoutArchive.dataset,
    "holdout",
    () => "fresh_epl_holdout",
    { includeFixtureLedger: true },
  );
  const ledger = holdout.fixtureLedger;
  if (!ledger) throw new Error("Fixture ledger collection was not enabled.");

  const eligibleFixtureIds = holdout.rows.map((row) => row.id);
  const holdoutSkippedFixtureIds = skippedIds(ledger);
  const holdoutRawFixtureIds = ledger.map((entry) => entry.id);
  let referenceComparison: Record<string, unknown> | null = null;

  const report: Record<string, unknown> = {
    schemaVersion: 1,
    protocolVersion: V8_PROTOCOL_VERSION,
    purpose: "Diagnostic-only V8 fixture eligibility ledger; no model fitting or prediction scoring.",
    modelFitted: false,
    predictionsScored: false,
    holdout: {
      archive: args.holdoutArchive,
      sha256: sha256(holdoutBytes),
      fixtureCount: ledger.length,
      eligibleFixtureCount: eligibleFixtureIds.length,
      skippedFixtureCount: holdoutSkippedFixtureIds.length,
      skippedByReason: holdout.skippedByReason,
      eligibleFixtureIds,
      skippedFixtureIds: holdoutSkippedFixtureIds,
    },
    fixtures: ledger,
  };

  if (args.referenceArchive) {
    const referenceBytes = await readFile(args.referenceArchive);
    const referenceArchive = parseV8Archive(referenceBytes, "holdout");
    const reference = prepareV8Rows(
      referenceArchive.dataset,
      "holdout",
      () => "fresh_epl_holdout",
      { includeFixtureLedger: true },
    );
    const referenceLedger = reference.fixtureLedger;
    if (!referenceLedger) throw new Error("Reference fixture ledger collection was not enabled.");

    const referenceEligibleFixtureIds = reference.rows.map((row) => row.id);
    const referenceSkippedFixtureIds = skippedIds(referenceLedger);
    const referenceRawFixtureIds = referenceLedger.map((entry) => entry.id);
    const holdoutRawSet = new Set(holdoutRawFixtureIds);
    const referenceRawSet = new Set(referenceRawFixtureIds);
    const holdoutEligibleSet = new Set(eligibleFixtureIds);
    const holdoutSkippedSet = new Set(holdoutSkippedFixtureIds);
    const referenceEligibleSet = new Set(referenceEligibleFixtureIds);
    const referenceSkippedSet = new Set(referenceSkippedFixtureIds);

    referenceComparison = {
      sameRawFixturePopulation: sameIdSet(holdoutRawFixtureIds, referenceRawFixtureIds),
      referenceOnlyRawFixtureIds: only(referenceRawSet, holdoutRawSet),
      holdoutOnlyRawFixtureIds: only(holdoutRawSet, referenceRawSet),
      referenceEligibleButHoldoutSkippedFixtureIds: only(referenceEligibleSet, holdoutEligibleSet)
        .filter((id) => holdoutSkippedSet.has(id)),
      holdoutEligibleButReferenceSkippedFixtureIds: only(holdoutEligibleSet, referenceEligibleSet)
        .filter((id) => referenceSkippedSet.has(id)),
    };
    report.reference = {
      archive: args.referenceArchive,
      sha256: sha256(referenceBytes),
      fixtureCount: referenceLedger.length,
      eligibleFixtureCount: referenceEligibleFixtureIds.length,
      skippedFixtureCount: referenceSkippedFixtureIds.length,
      skippedByReason: reference.skippedByReason,
      eligibleFixtureIds: referenceEligibleFixtureIds,
      skippedFixtureIds: referenceSkippedFixtureIds,
      comparison: referenceComparison,
    };
  }

  await writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({
    output: args.jsonOut,
    fixtures: ledger.length,
    eligible: eligibleFixtureIds.length,
    skipped: holdoutSkippedFixtureIds.length,
    skippedByReason: holdout.skippedByReason,
    referenceArchive: args.referenceArchive,
    referenceComparison,
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error("[v8-ledger] failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

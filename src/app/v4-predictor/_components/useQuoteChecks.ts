"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isExecutableBookmakerName } from "@/lib/bookmakerIdentity";
import {
  V8_QUOTE_DRIFT_TOLERANCE,
  type V8QuoteCheck,
  type V8QuoteStatus,
} from "@/lib/v8-causal-snapshot/types";
import type { SlateModel, SlateRow, SlateSnapshot } from "./useSlate";
import { isFixtureLocked } from "./fixtureLock";

export function quoteKey(snapshotId: string, fixtureId: string): string {
  return `${snapshotId}:${fixtureId}`;
}

function sessionKey(key: string): string {
  return `v8-quote-latch:${key}`;
}

function validCheck(value: unknown, fixtureId: string): V8QuoteCheck | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const status = raw.status as V8QuoteStatus;
  if (raw.fixtureId !== fixtureId || !["current", "stale", "quote_unavailable"].includes(status)) {
    return null;
  }
  if (status === "quote_unavailable") {
    return typeof raw.reason === "string" && raw.reason.trim().length > 0
      ? { ...raw, fixtureId, status } as V8QuoteCheck
      : null;
  }

  // A bare `{ status: "current" }` is not evidence of a live quote. Require
  // the complete same-book result and verify its arithmetic and threshold so a
  // malformed response cannot unlock manual submission.
  if (!isExecutableBookmakerName(raw.bookmaker) || raw.market !== "h2h" ||
      !["Home", "Draw", "Away"].includes(raw.selection as string) ||
      typeof raw.observedAt !== "string" || !Number.isFinite(Date.parse(raw.observedAt))) {
    return null;
  }
  const snapshotProbability = raw.snapshotProbability;
  const liveProbability = raw.liveProbability;
  const drift = raw.drift;
  if (typeof snapshotProbability !== "number" || !Number.isFinite(snapshotProbability) ||
      snapshotProbability <= 0 || snapshotProbability > 1 ||
      typeof liveProbability !== "number" || !Number.isFinite(liveProbability) ||
      liveProbability <= 0 || liveProbability > 1 ||
      typeof drift !== "number" || !Number.isFinite(drift) || drift < 0) {
    return null;
  }
  const expectedDrift = Math.abs(liveProbability - snapshotProbability) / snapshotProbability;
  if (Math.abs(expectedDrift - drift) > 1e-9) return null;
  if ((status === "current" && drift > V8_QUOTE_DRIFT_TOLERANCE) ||
      (status === "stale" && drift <= V8_QUOTE_DRIFT_TOLERANCE)) {
    return null;
  }
  return { ...raw, fixtureId, status } as V8QuoteCheck;
}

function readLatch(key: string, fixtureId: string): V8QuoteCheck | null {
  if (typeof window === "undefined") return null;
  try {
    return validCheck(JSON.parse(window.sessionStorage.getItem(sessionKey(key)) ?? "null"), fixtureId);
  } catch {
    return null;
  }
}

/**
 * Option-B quote state is deliberately separate from SlateRow. A result is
 * latched per snapshot/fixture in sessionStorage, so reloads and re-renders do
 * not make a warning flicker or trigger another provider request.
 */
export function useQuoteChecks(
  rows: readonly SlateRow[],
  snapshot: SlateSnapshot | null,
  model: SlateModel,
) {
  const snapshotId = snapshot?.id ?? null;
  const latchSnapshotId = snapshot
    ? `${snapshot.id}:${snapshot.generatedAt}:${snapshot.cutoffAt}`
    : null;
  const [quotes, setQuotes] = useState<Record<string, V8QuoteCheck>>({});
  const [checking, setChecking] = useState<Record<string, boolean>>({});
  const quotesRef = useRef<Record<string, V8QuoteCheck>>({});
  const flightsRef = useRef(new Map<string, Promise<V8QuoteCheck>>());

  const commit = useCallback((key: string, check: V8QuoteCheck) => {
    quotesRef.current = { ...quotesRef.current, [key]: check };
    setQuotes(quotesRef.current);
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.setItem(sessionKey(key), JSON.stringify(check));
      } catch {
        // Storage can be disabled; the in-memory latch still prevents flicker.
      }
    }
  }, []);

  useEffect(() => {
    if (model !== "v8" || !latchSnapshotId) return;
    const next = { ...quotesRef.current };
    for (const row of rows) {
      if (!row.fixtureId) continue;
      const key = quoteKey(latchSnapshotId, row.fixtureId);
      const latched = readLatch(key, row.fixtureId);
      if (latched) next[key] = latched;
    }
    quotesRef.current = next;
    setQuotes(next);
  }, [rows, latchSnapshotId, model]);

  const checkQuote = useCallback(async (row: SlateRow): Promise<V8QuoteCheck | null> => {
    if (model !== "v8" || !snapshotId || !latchSnapshotId || !row.fixtureId) return null;
    // Do not spend provider quota or latch a post-cutoff quote in the browser.
    // The server repeats this check before touching the provider adapter.
    if (row.locked === true || isFixtureLocked(row, Date.now())) return null;
    const key = quoteKey(latchSnapshotId, row.fixtureId);
    const existing = quotesRef.current[key] ?? readLatch(key, row.fixtureId);
    if (existing) {
      commit(key, existing);
      return existing;
    }
    const existingFlight = flightsRef.current.get(key);
    if (existingFlight) return existingFlight;

    setChecking((previous) => ({ ...previous, [key]: true }));
    const flight = (async (): Promise<V8QuoteCheck> => {
      try {
        const response = await fetch("/api/v8-predictor/quote-check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ snapshotId, fixtureIds: [row.fixtureId] }),
          cache: "no-store",
        });
        const data = await response.json().catch(() => null) as {
          status?: unknown;
          snapshotId?: unknown;
          checks?: unknown;
        } | null;
        if (!response.ok || !data || data.status !== "ok" || data.snapshotId !== snapshotId ||
            !Array.isArray(data.checks) || data.checks.length !== 1) {
          throw new Error("quote_unavailable");
        }
        const check = validCheck(data.checks[0], row.fixtureId!) ?? {
          fixtureId: row.fixtureId!,
          status: "quote_unavailable" as const,
          reason: "invalid_quote_response",
        };
        commit(key, check);
        return check;
      } catch {
        const check: V8QuoteCheck = {
          fixtureId: row.fixtureId!,
          status: "quote_unavailable",
          reason: "quote_check_failed",
        };
        commit(key, check);
        return check;
      } finally {
        setChecking((previous) => ({ ...previous, [key]: false }));
        flightsRef.current.delete(key);
      }
    })();
    flightsRef.current.set(key, flight);
    return flight;
  }, [commit, model, snapshotId, latchSnapshotId]);

  // Quote checks are background annotations only. They never delay or alter
  // the immutable slate response; an unavailable identity stays explicitly
  // unavailable instead of leaving a ready-looking card.
  useEffect(() => {
    if (model !== "v8" || !snapshotId || !latchSnapshotId) return;
    for (const row of rows) {
      if (row.status === "ready" && row.fixtureId) void checkQuote(row);
    }
  }, [rows, model, snapshotId, latchSnapshotId, checkQuote]);

  const quoteFor = useCallback((row: SlateRow): V8QuoteCheck | null => {
    if (!latchSnapshotId) return null;
    if (!row.fixtureId) {
      return { fixtureId: "", status: "quote_unavailable", reason: "fixture_identity_unavailable" };
    }
    return quotes[quoteKey(latchSnapshotId, row.fixtureId)] ?? null;
  }, [quotes, latchSnapshotId]);

  const checkingFor = useCallback((row: SlateRow): boolean => {
    if (!latchSnapshotId || !row.fixtureId) return false;
    return Boolean(checking[quoteKey(latchSnapshotId, row.fixtureId)]);
  }, [checking, latchSnapshotId]);

  return { checkQuote, quoteFor, checkingFor };
}

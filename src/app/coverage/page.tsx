"use client";

// ĞIGI GIVØ — Settlement Coverage dashboard (Phase 2 provenance).
//
// Shows exactly which sources decided settled picks:
//   "87% SportScore, 9% API-Football, 4% no-data MISS".
// Data comes from GET /api/coverage (performance_log rollups + daily-picks
// per-pick settledBy labels).

import { useCallback, useEffect, useState } from "react";

interface CoverageRow {
  source: string;
  count: number;
  pct: number;
}

interface CoverageData {
  generatedAt: string;
  total: number;
  bySource: CoverageRow[];
  noDataMissPct: number;
}

/** One horizontal bar: source name, count, percentage. */
function SourceBar({ row, max }: { row: CoverageRow; max: number }) {
  const width = max > 0 ? Math.max(2, Math.round((row.count / max) * 100)) : 0;
  // "void:no-data" = pre-mandate key, "no-data" = normalized key.
  const isVoid = row.source === "no-data" || row.source === "void:no-data";
  return (
    <div className="flex items-center gap-3 py-2">
      <div className="w-44 shrink-0 truncate text-sm" title={row.source}>
        {row.source}
      </div>
      <div className="h-5 flex-1 overflow-hidden rounded bg-white/10">
        <div
          className={`h-full rounded ${isVoid ? "bg-amber-500/80" : "bg-cyan-500/80"}`}
          style={{ width: `${width}%` }}
        />
      </div>
      <div className="w-28 shrink-0 text-right text-sm tabular-nums">
        {row.pct}% <span className="text-white/50">({row.count})</span>
      </div>
    </div>
  );
}

export default function CoveragePage() {
  const [data, setData] = useState<CoverageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchCoverage = useCallback(async (): Promise<CoverageData> => {
    const response = await fetch("/api/coverage", { cache: "no-store" });
    if (!response.ok) throw new Error(`coverage request failed (${response.status})`);
    return (await response.json()) as CoverageData;
  }, []);

  // Initial load: every setState happens after the await — the effect body
  // itself performs no synchronous state updates (react-hooks/set-state-in-effect).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const payload = await fetchCoverage();
        if (!cancelled) setData(payload);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "failed to load coverage");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchCoverage]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchCoverage());
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load coverage");
    } finally {
      setLoading(false);
    }
  }, [fetchCoverage]);

  const max = data && data.bySource.length > 0 ? data.bySource[0].count : 0;

  return (
    <main className="mx-auto max-w-3xl px-4 py-8">
      <header className="mb-6 flex items-baseline justify-between">
        <div>
          <h1 className="text-2xl font-bold">Settlement Coverage</h1>
          <p className="text-sm text-white/60">
            Which source decided each settled pick
            {data ? ` · ${data.total} picks stamped` : ""}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          className="rounded border border-white/20 px-3 py-1 text-sm hover:bg-white/10"
          disabled={loading}
        >
          {loading ? "Loading…" : "Refresh"}
        </button>
      </header>

      {error && (
        <p className="mb-4 rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">
          {error}
        </p>
      )}

      {loading && !data && <p className="text-sm text-white/50">Loading coverage…</p>}

      {data && (
        <>
          {data.bySource.length === 0 ? (
            <p className="text-sm text-white/50">
              No settled picks stamped yet — provenance starts with the next
              settlement run.
            </p>
          ) : (
            <section className="rounded border border-white/10 p-4">
              {data.bySource.map((row) => (
                <SourceBar key={row.source} row={row} max={max} />
              ))}
            </section>
          )}
          <footer className="mt-4 flex justify-between text-sm text-white/60">
            <span>
              no-data MISS: <strong className="text-amber-300">{data.noDataMissPct}%</strong>
            </span>
            <span>Generated {new Date(data.generatedAt).toLocaleString()}</span>
          </footer>
        </>
      )}
    </main>
  );
}

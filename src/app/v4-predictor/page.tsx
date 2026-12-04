import { Suspense } from "react";
import { CommanderView } from "./_components/CommanderView";
import { ErrorBoundary } from "@/app/_components/ErrorBoundary";

export const metadata = {
  title: "V4 Predictor — Matchweek Commander",
};

/**
 * Paradigm B lives at /v4-predictor.
 *
 * The whole view is client-side because it depends on localStorage (overrides)
 * and a live clock (countdown). `Suspense` is required around `useSearchParams`
 * so Next can prerender the shell.
 */
export default function V4PredictorPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-[#0A0C10] p-4">
          <div className="mx-auto max-w-md space-y-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="h-[86px] animate-pulse rounded-2xl border border-white/[0.06] bg-white/[0.03]"
              />
            ))}
          </div>
        </div>
      }
    >
      <ErrorBoundary>
        <CommanderView />
      </ErrorBoundary>
    </Suspense>
  );
}

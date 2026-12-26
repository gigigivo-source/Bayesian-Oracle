import { Suspense } from "react";
import { CommanderView } from "./_components/CommanderView";
import { ErrorBoundary } from "@/app/_components/ErrorBoundary";

export const metadata = {
  title: "V8 Ensemble — Matchweek Commander",
};

/**
 * This is a compatibility URL for the canonical /v8-predictor view. Its active
 * engine is V8; V4 output is not used as a fallback.
 *
 * The whole view is client-side because it depends on localStorage (overrides)
 * and a live clock (countdown). `Suspense` is required around `useSearchParams`
 * so Next can prerender the shell.
 */
export default function V8PredictorPage() {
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
        <CommanderView model="v8" />
      </ErrorBoundary>
    </Suspense>
  );
}

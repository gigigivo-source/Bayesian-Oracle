import { Suspense } from "react";
import { CommanderView } from "@/app/v4-predictor/_components/CommanderView";
import { ErrorBoundary } from "@/app/_components/ErrorBoundary";

export const metadata = {
  title: "V6 Hybrid Market — Matchweek Commander",
};

/** V6 has a separate route and override namespace; V4/V5 picks are not reused. */
export default function V6PredictorPage() {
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
        <CommanderView model="v6" />
      </ErrorBoundary>
    </Suspense>
  );
}

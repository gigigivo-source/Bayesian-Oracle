"use client";

export function AuthRequiredNotice({ onRetry }: { onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="rounded-xl border border-amber-400/30 bg-amber-400/5 p-6 text-center"
    >
      <div className="mb-2 text-lg font-bold text-amber-200">Private tracking data is locked</div>
      <p className="mx-auto mb-4 max-w-xl text-sm text-slate-300">
        This browser could not access the protected records. Open access setup to arm this device, then retry.
      </p>
      <div className="flex flex-wrap justify-center gap-3">
        <a
          href="/setup"
          className="inline-flex items-center rounded-lg border border-amber-400/40 bg-amber-400/10 px-4 py-2 text-xs font-bold text-amber-100 transition hover:bg-amber-400/20"
        >
          Open access setup
        </a>
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center rounded-lg border border-slate-600 bg-slate-800 px-4 py-2 text-xs font-bold text-slate-200 transition hover:bg-slate-700"
          >
            Retry
          </button>
        ) : null}
      </div>
    </div>
  );
}

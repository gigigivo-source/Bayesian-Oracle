"use client";

import {
  CANONICAL_METRIC_KEYS,
  type CanonicalFixtureFieldStates,
  type CanonicalMetricKey,
  type CanonicalMetricObservation,
  type FieldLifecycleState,
  type NoDataReason,
} from "@/lib/data/oracleContract";

const METRIC_LABELS: Record<CanonicalMetricKey, string> = {
  team_xG: "Team expected goals (xG)",
  team_xGA: "Team expected goals against (xGA)",
  goals_scored: "Goals scored",
  goals_conceded: "Goals conceded",
  corner_average_per_game: "Corners per game",
  raw_corner_count: "Raw corner count",
  player_xG: "Player expected goals (xG)",
};

const NO_DATA_REASON_LABELS: Record<NoDataReason, string> = {
  timeout: "An eligible source timed out",
  "provider-no-data": "Eligible sources returned no data",
  "credential-unavailable": "Required provider credentials were unavailable",
  "environment-unreachable": "The provider environment was unreachable",
  "identity-mismatch": "Source data did not match this fixture",
  "no-eligible-sources": "No eligible sources were available",
  "multiple-source-failures": "Multiple eligible sources failed",
  "all-eligible-sources-exhausted": "All eligible sources exhausted",
};

const STATUS_TONES: Record<string, string> = {
  observed: "border-emerald-400/35 bg-emerald-400/10 text-emerald-200",
  conflicting: "border-amber-400/35 bg-amber-400/10 text-amber-200",
  exhausted: "border-rose-400/30 bg-rose-400/10 text-rose-200",
  deferred: "border-cyan-400/30 bg-cyan-400/10 text-cyan-200",
  unresolved: "border-slate-500/35 bg-slate-500/10 text-slate-300",
};

interface ObservationGroup {
  key: string;
  label: string;
  observations: CanonicalMetricObservation[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayString(value: unknown, fallback = "Not reported"): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function isDisplayObservation(value: unknown): value is CanonicalMetricObservation {
  if (!isRecord(value) || typeof value.value !== "number" || !Number.isFinite(value.value)) return false;
  if (!isRecord(value.subject)) return false;
  return typeof value.subject.entity_type === "string" &&
    typeof value.subject.canonical_team_id === "string" &&
    typeof value.subject.home_away_orientation === "string";
}

function metricValue(metric: CanonicalMetricKey, value: number): string {
  const decimals = metric === "raw_corner_count" ? 0 : 2;
  const suffix: Record<CanonicalMetricKey, string> = {
    team_xG: "xG",
    team_xGA: "xGA",
    goals_scored: "goals",
    goals_conceded: "goals",
    corner_average_per_game: "corners/game",
    raw_corner_count: "corners",
    player_xG: "xG",
  };
  return `${value.toFixed(decimals)} ${suffix[metric]}`;
}

function subjectKey(observation: CanonicalMetricObservation): string {
  const subject = observation.subject;
  return JSON.stringify([
    subject.entity_type,
    subject.canonical_team_id,
    subject.canonical_competition_id,
    subject.canonical_event_id,
    subject.home_away_orientation,
    subject.entity_type === "player" ? subject.canonical_player_id : null,
  ]);
}

function subjectLabel(observation: CanonicalMetricObservation): string {
  const subject = observation.subject;
  const side = subject.home_away_orientation === "neutral"
    ? "Neutral"
    : subject.home_away_orientation === "home" ? "Home" : "Away";
  return subject.entity_type === "player"
    ? `${side} · ${displayString(subject.canonical_player_id, "Player")}`
    : side;
}

function observationSourceKey(observation: CanonicalMetricObservation): string {
  const provenance: Record<string, unknown> = isRecord(observation.provenance)
    ? observation.provenance
    : {};
  return displayString(provenance.source_name, "unattributed-source");
}

function groupObservations(observations: readonly CanonicalMetricObservation[]): ObservationGroup[] {
  const groups = new Map<string, ObservationGroup>();
  for (const observation of observations) {
    const key = subjectKey(observation);
    const existing = groups.get(key);
    if (existing) {
      existing.observations.push(observation);
    } else {
      groups.set(key, {
        key,
        label: subjectLabel(observation),
        observations: [observation],
      });
    }
  }
  return [...groups.values()];
}

function stateStatusLabel(state: FieldLifecycleState): string {
  switch (state.status) {
    case "observed": return "Observed";
    case "conflicting": return "Conflicting";
    case "exhausted": return "N/A";
    case "deferred": return "Pending";
    case "unresolved": return "Pending";
  }
}

function stateMessage(state: FieldLifecycleState, hasObservations: boolean): string {
  switch (state.status) {
    case "observed":
      return hasObservations ? "" : "Observed (no renderable value was supplied)";
    case "conflicting":
      return hasObservations ? "" : "Conflicting (no renderable values were supplied)";
    case "exhausted":
      return `N/A (${NO_DATA_REASON_LABELS[state.n_a_reason] ?? state.n_a_reason})`;
    case "deferred":
      return "Pending (Time budget expired, enriching in background)";
    case "unresolved":
      return "Pending (Source results have not settled yet)";
  }
}

function stateFailures(state: FieldLifecycleState): readonly { source_name: string; reason: string }[] {
  return Array.isArray(state.failures) ? state.failures : [];
}

function FieldObservation({
  observation,
  metric,
  showVersus,
}: {
  observation: CanonicalMetricObservation;
  metric: CanonicalMetricKey;
  showVersus: boolean;
}) {
  const provenance: Record<string, unknown> = isRecord(observation.provenance)
    ? observation.provenance
    : {};
  const source = displayString(provenance.source_name, "Unattributed");
  const method = displayString(provenance.fetch_method);
  const measurementBasis = displayString(provenance.measurement_basis, displayString(observation.measurement_basis));
  const sampleSize = typeof provenance.sample_size === "number" && Number.isFinite(provenance.sample_size)
    ? String(provenance.sample_size)
    : "Not reported";
  const asOfDate = displayString(provenance.as_of_date);
  const timestamp = displayString(provenance.timestamp);
  const unit = displayString(observation.unit);

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="oracle-field-observation">
      {showVersus ? <span aria-label="versus" className="font-mono text-xs font-bold text-amber-300">vs</span> : null}
      <span className="font-mono text-sm font-bold text-white">
        {metricValue(metric, observation.value)}
      </span>
      <span className="text-[10px] font-mono text-slate-400">{subjectLabel(observation)}</span>
      <span className="inline-flex max-w-full flex-wrap items-center gap-1 rounded border border-slate-600/70 bg-slate-950/50 px-1.5 py-1 text-[10px] font-mono text-slate-300">
        <span>Source: {source}</span>
        <span aria-hidden="true" className="text-slate-600">|</span>
        <span>Method: {method}</span>
      </span>
      <details className="w-full text-[10px] font-mono text-slate-400">
        <summary className="w-fit cursor-pointer rounded px-1 py-0.5 text-cyan-200 underline decoration-dotted underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300/70">
          Provenance details
        </summary>
        <dl className="mt-1 grid grid-cols-[max-content_1fr] gap-x-2 gap-y-0.5 rounded border border-slate-700 bg-black/20 p-2">
          <dt>Fetch method</dt><dd>{method}</dd>
          <dt>Measurement basis</dt><dd>{measurementBasis}</dd>
          <dt>Sample size</dt><dd>{sampleSize}</dd>
          <dt>Unit</dt><dd>{unit}</dd>
          <dt>As of</dt><dd>{asOfDate}</dd>
          <dt>Retrieved</dt><dd>{timestamp}</dd>
        </dl>
      </details>
    </div>
  );
}

function LifecycleRow({ metric, state }: { metric: CanonicalMetricKey; state: FieldLifecycleState }) {
  const isObservationState = state.status === "observed" || state.status === "conflicting";
  const observations = isObservationState && Array.isArray(state.observations)
    ? state.observations.filter(isDisplayObservation)
    : [];
  const groups = groupObservations(observations);
  const message = stateMessage(state, observations.length > 0);
  const failures = stateFailures(state);
  const pendingSources = "pending_source_names" in state ? state.pending_source_names : [];

  return (
    <li
      className="rounded-lg border border-slate-700/80 bg-slate-950/40 p-3"
      data-testid="oracle-field-state-row"
      data-status={state.status}
      aria-label={`${METRIC_LABELS[metric]} ${state.status}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-slate-200">{METRIC_LABELS[metric]}</h4>
        <span className={`rounded-full border px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider ${STATUS_TONES[state.status] ?? STATUS_TONES.unresolved}`}>
          {stateStatusLabel(state)}
        </span>
      </div>

      {groups.length ? (
        <div className="mt-2 space-y-2">
          {groups.map((group) => (
            <div key={group.key} className="space-y-1.5">
              {groups.length > 1 ? <div className="text-[10px] font-mono uppercase tracking-wide text-slate-500">{group.label}</div> : null}
              {group.observations.map((observation, index) => (
                <FieldObservation
                  key={`${group.key}:${observationSourceKey(observation)}:${index}`}
                  observation={observation}
                  metric={metric}
                  showVersus={state.status === "conflicting" && index > 0}
                />
              ))}
            </div>
          ))}
        </div>
      ) : null}

      {message ? (
        <p role="status" className="mt-2 text-xs font-mono text-slate-300">{message}</p>
      ) : null}

      {(pendingSources.length > 0 || failures.length > 0) ? (
        <details className="mt-2 text-[10px] font-mono text-slate-500">
          <summary className="w-fit cursor-pointer underline decoration-dotted underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300/70">
            Source trace
          </summary>
          {pendingSources.length > 0 ? (
            <p className="mt-1">Pending sources: {pendingSources.join(", ")}</p>
          ) : null}
          {failures.length > 0 ? (
            <ul className="mt-1 space-y-0.5">
              {failures.map((failure, index) => (
                <li key={`${failure.source_name}:${failure.reason}:${index}`}>
                  {failure.source_name}: {failure.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}
    </li>
  );
}

/** Renders canonical field lifecycle without conflating exhaustion with deferral. */
export function OracleFieldLifecyclePanel({
  fields,
  className = "",
  cachedSnapshot = false,
  refreshStatus,
}: {
  fields?: CanonicalFixtureFieldStates | null;
  className?: string;
  cachedSnapshot?: boolean;
  refreshStatus?: string;
}) {
  const rows = CANONICAL_METRIC_KEYS.flatMap((metric) => {
    const state = fields?.[metric] as FieldLifecycleState | undefined;
    return state ? [{ metric, state }] : [];
  });

  return (
    <div
      aria-label="Canonical stats source lifecycle"
      data-testid="oracle-field-state-panel"
      className={`rounded-xl border border-slate-700/80 bg-slate-900/70 p-3 ${className}`.trim()}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200">
          Canonical stats source lifecycle{cachedSnapshot ? " · cached snapshot" : ""}
        </h3>
        <span className="text-[9px] font-mono text-slate-500">
          {cachedSnapshot && refreshStatus
            ? `Cached field trace · latest refresh ${refreshStatus}`
            : cachedSnapshot ? "Cached source values and original field lifecycle" : "Source values and availability by metric"}
        </span>
      </div>
      {rows.length ? (
        <ul className="grid gap-2 sm:grid-cols-2">
          {rows.map(({ metric, state }) => (
            <LifecycleRow key={metric} metric={metric} state={state} />
          ))}
        </ul>
      ) : (
        <p role="status" className="rounded-lg border border-slate-700 bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
          No canonical field states were reported for this match; source availability is unknown, not exhausted.
        </p>
      )}
    </div>
  );
}

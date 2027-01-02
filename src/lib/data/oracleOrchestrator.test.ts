import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CIRCUIT_BREAKER_FAILURE_THRESHOLD,
  MAX_HISTORY_SOURCE_TIMEOUT_MS,
  MAX_SOURCE_TIMEOUT_MS,
  createUniversalAskOrchestrator,
  type MockSourceAdapter,
  type MockSourceAdapterRequest,
  type MockSourceAdapterResponse,
  type OracleOrchestratorEvent,
} from "./oracleOrchestrator";
import { SOURCE_FAILURE_REASONS, type CanonicalFixtureIdentity, type SourceFailureReason } from "./oracleContract";
import {
  countPendingDiagnosticBackgroundWork,
  diagnosticObservations,
  runDiagnosticReadOnly,
  waitForDiagnosticBackgroundWork,
} from "../diagnosticReadOnly";

const FIXTURE: CanonicalFixtureIdentity = {
  canonical_competition_id: "league-1",
  canonical_event_id: "event-1",
  canonical_home_team_id: "team-home",
  canonical_away_team_id: "team-away",
};

const REQUEST = {
  fixture: FIXTURE,
  requested_fields: ["team_xG", "team_xGA"] as const,
};

function makeObservation(
  metric: "team_xG" | "team_xGA",
  sourceName: string,
  overrides: {
    canonical_event_id?: string;
    value?: number;
  } = {},
): Record<string, unknown> {
  return {
    metric,
    value: overrides.value ?? (metric === "team_xG" ? 1.42 : 1.18),
    unit: "goals",
    measurement_basis: "match_observation",
    subject: {
      entity_type: "team",
      canonical_team_id: "team-home",
      canonical_competition_id: "league-1",
      canonical_event_id: overrides.canonical_event_id ?? "event-1",
      home_away_orientation: "home",
    },
    provenance: {
      source_name: sourceName,
      timestamp: "2026-08-21T09:00:00Z",
      as_of_date: "2026-08-21",
      measurement_basis: "match_observation",
      sample_size: 1,
    },
  };
}

function mockSource(options: {
  source_name: string;
  supports: MockSourceAdapter["supports"];
  fetch: MockSourceAdapter["fetch"];
  speed_tier?: MockSourceAdapter["speed_tier"];
  reliability?: number;
  credentials_available?: boolean;
  timeout_ms?: number;
  timeout_class?: MockSourceAdapter["timeout_class"];
}): MockSourceAdapter {
  return {
    source_name: options.source_name,
    supports: options.supports,
    fetch: options.fetch,
    speed_tier: options.speed_tier ?? "fast",
    reliability: options.reliability ?? 0.95,
    credentials_available: options.credentials_available ?? true,
    ...(options.timeout_ms === undefined ? {} : { timeout_ms: options.timeout_ms }),
    ...(options.timeout_class === undefined ? {} : { timeout_class: options.timeout_class }),
  };
}

function observationsFor(
  request: MockSourceAdapterRequest,
  sourceName: string,
): MockSourceAdapterResponse {
  return {
    kind: "observations",
    observations: request.fields.flatMap((field) =>
      field === "team_xG" || field === "team_xGA"
        ? [makeObservation(field, sourceName)]
        : [],
    ),
  };
}

function statusOf(
  result: Awaited<ReturnType<ReturnType<typeof createUniversalAskOrchestrator>["ask"]>["initial"]>,
  field: "team_xG" | "team_xGA",
): string | undefined {
  return result.fields[field]?.status;
}

function failureReasonOf(
  result: Awaited<ReturnType<ReturnType<typeof createUniversalAskOrchestrator>["ask"]>["initial"]>,
  field: "team_xG" | "team_xGA",
): readonly SourceFailureReason[] {
  const state = result.fields[field];
  return state?.failures.map(({ reason }) => reason) ?? [];
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Universal Ask orchestration", () => {
  it("keeps valid observations while recording a declared partial field failure", async () => {
    const source = mockSource({
      source_name: "PartialBridge",
      supports: ["team_xG", "team_xGA"],
      fetch: async () => ({
        kind: "observations",
        observations: [makeObservation("team_xG", "PartialBridge")],
        field_failures: { team_xGA: "environment-unreachable" },
      }),
    });
    const result = await createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG", "team_xGA"],
    }, [source], { global_deadline_ms: 100 }).completion;

    expect(statusOf(result, "team_xG")).toBe("observed");
    expect(statusOf(result, "team_xGA")).toBe("exhausted");
    expect(failureReasonOf(result, "team_xGA")).toContain("environment-unreachable");
  });

  it.each([401, 402] as const)(
    "exhausts a provider-scoped HTTP %i failure and continues with remaining sources",
    async (httpStatus) => {
      const events: OracleOrchestratorEvent[] = [];
      const calls: string[] = [];
      const denied = mockSource({
        source_name: `AccessDenied${httpStatus}`,
        supports: ["team_xG", "team_xGA"],
        fetch: async () => ({
          kind: "failure",
          reason: "environment-unreachable",
          http_status: httpStatus,
        }),
      });
      const remaining = mockSource({
        source_name: "RemainingProvider",
        supports: ["team_xG"],
        speed_tier: "slow",
        fetch: async (request) => {
          calls.push("RemainingProvider");
          return observationsFor(request, "RemainingProvider");
        },
      });
      const orchestrator = createUniversalAskOrchestrator();
      const result = await orchestrator.ask(REQUEST, [denied, remaining], {
        global_deadline_ms: 100,
        on_event: (event) => events.push(event),
      }).completion;

      expect(calls).toEqual(["RemainingProvider"]);
      expect(statusOf(result, "team_xG")).toBe("observed");
      expect(failureReasonOf(result, "team_xG")).toContain("provider-access-denied");
      expect(statusOf(result, "team_xGA")).toBe("exhausted");
      expect(failureReasonOf(result, "team_xGA")).toContain("provider-access-denied");
      expect(events).toContainEqual(expect.objectContaining({
        type: "source-failed",
        source_name: denied.source_name,
        reason: "provider-access-denied",
        http_status: httpStatus,
      }));
      expect(result.circuit_breakers[denied.source_name]).toMatchObject({
        status: "closed",
        consecutive_failures: 1,
      });
    },
  );

  it("dispatches only supported fields in bounded speed/reliability waves", async () => {
    const events: OracleOrchestratorEvent[] = [];
    const calls: Array<{ source_name: string; fields: readonly string[] }> = [];
    const fastTeamXG = mockSource({
      source_name: "FastHighReliabilityXG",
      supports: ["team_xG"],
      fetch: async (request) => {
        calls.push({ source_name: "FastHighReliabilityXG", fields: request.fields });
        return observationsFor(request, "FastHighReliabilityXG");
      },
    });
    const fastStandardReliabilityXGA = mockSource({
      source_name: "FastStandardReliabilityXGA",
      supports: ["team_xGA"],
      reliability: 0.8,
      fetch: async (request) => {
        calls.push({ source_name: "FastStandardReliabilityXGA", fields: request.fields });
        return observationsFor(request, "FastStandardReliabilityXGA");
      },
    });
    const slowHighReliabilityXGA = mockSource({
      source_name: "SlowHighReliabilityXGA",
      supports: ["team_xGA"],
      speed_tier: "slow",
      fetch: async (request) => {
        calls.push({ source_name: "SlowHighReliabilityXGA", fields: request.fields });
        return observationsFor(request, "SlowHighReliabilityXGA");
      },
    });
    const irrelevantSource = mockSource({
      source_name: "PlayerOnly",
      supports: ["player_xG"],
      fetch: async () => {
        throw new Error("A source without requested fields must not be called.");
      },
    });
    const orchestrator = createUniversalAskOrchestrator();

    const handle = orchestrator.ask(REQUEST, [
      fastTeamXG,
      fastStandardReliabilityXGA,
      slowHighReliabilityXGA,
      irrelevantSource,
    ], {
      global_deadline_ms: 1_000,
      on_event: (event) => events.push(event),
    });

    const initial = await handle.initial;
    expect(initial.version).toBe(1);
    expect(statusOf(initial, "team_xG")).toBe("observed");
    expect(statusOf(initial, "team_xGA")).toBe("unresolved");
    const completed = await handle.completion;

    expect(completed.version).toBe(2);
    expect(statusOf(completed, "team_xGA")).toBe("observed");
    expect(calls).toEqual(expect.arrayContaining([
      { source_name: "FastHighReliabilityXG", fields: ["team_xG"] },
      { source_name: "FastStandardReliabilityXGA", fields: ["team_xGA"] },
      { source_name: "SlowHighReliabilityXGA", fields: ["team_xGA"] },
    ]));
    expect(calls.some(({ source_name }) => source_name === "PlayerOnly")).toBe(false);

    const waveEvents = events.filter((event) => event.type === "wave-started");
    expect(waveEvents.map((event) => event.type === "wave-started"
      ? event.sources.map(({ source_name }) => source_name)
      : [])).toEqual([
      ["FastHighReliabilityXG"],
      ["FastStandardReliabilityXGA"],
      ["SlowHighReliabilityXGA"],
    ]);
    const initialIndex = events.findIndex((event) => event.type === "initial-result");
    const secondWaveIndex = events.findIndex((event) =>
      event.type === "wave-started" && event.wave_number === 2,
    );
    expect(initialIndex).toBeLessThan(secondWaveIndex);
  });

  it("enforces the 30000 ms source ceiling and aborts the timed-out mock", async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    let completionSettled = false;
    const neverCompletes = new Promise<MockSourceAdapterResponse>(() => undefined);
    const source = mockSource({
      source_name: "SlowMock",
      supports: ["team_xG"],
      timeout_ms: 40_000,
      fetch: async (_request, context) => {
        observedSignal = context.signal;
        return neverCompletes;
      },
    });
    const orchestrator = createUniversalAskOrchestrator();
    const handle = orchestrator.ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG"],
    }, [source], { global_deadline_ms: 60_000 });
    void handle.completion.then(() => {
      completionSettled = true;
    });

    expect(MAX_SOURCE_TIMEOUT_MS).toBe(30_000);
    await vi.advanceTimersByTimeAsync(MAX_SOURCE_TIMEOUT_MS - 1);
    expect(completionSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await handle.completion;

    expect(completionSettled).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    expect(statusOf(result, "team_xG")).toBe("exhausted");
    expect(failureReasonOf(result, "team_xG")).toContain("timeout");
  });

  it("allows the explicit history timeout class up to the shared 30000 ms ceiling", async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let resolveFetch: ((response: MockSourceAdapterResponse) => void) | undefined;
    const pending = new Promise<MockSourceAdapterResponse>((resolve) => { resolveFetch = resolve; });
    const source = mockSource({
      source_name: "HistoryBudget",
      supports: ["team_xG"],
      timeout_ms: MAX_HISTORY_SOURCE_TIMEOUT_MS,
      timeout_class: "history",
      fetch: async (_request, context) => {
        observedSignal = context.signal;
        markStarted?.();
        return pending;
      },
    });
    const handle = createUniversalAskOrchestrator().ask({
      fixture: FIXTURE,
      requested_fields: ["team_xG"],
    }, [source], { global_deadline_ms: 100 });

    await started;
    await vi.advanceTimersByTimeAsync(MAX_SOURCE_TIMEOUT_MS - 1);
    await handle.initial;

    expect(MAX_HISTORY_SOURCE_TIMEOUT_MS).toBe(30_000);
    expect(observedSignal?.aborted).toBe(false);
    resolveFetch?.(observationsFor({ fixture: FIXTURE, fields: ["team_xG"] }, "HistoryBudget"));
    const result = await handle.completion;

    expect(statusOf(result, "team_xG")).toBe("observed");
    expect(observedSignal?.aborted).toBe(false);
  });

  it("opens the provider circuit on its second failure, cools down, then permits a new call", async () => {
    let now = 1_000;
    let calls = 0;
    const source = mockSource({
      source_name: "TwoStrikes",
      supports: ["team_xG"],
      fetch: async (request) => {
        calls += 1;
        return calls < 3
          ? { kind: "failure", reason: "environment-unreachable" }
          : observationsFor(request, "TwoStrikes");
      },
    });
    const orchestrator = createUniversalAskOrchestrator({
      cooldown_ms: 5_000,
      now: () => now,
    });
    const askOnce = (on_event?: (event: OracleOrchestratorEvent) => void) =>
      orchestrator.ask({ fixture: FIXTURE, requested_fields: ["team_xG"] }, [source], {
        global_deadline_ms: 500,
        on_event,
      });

    const first = await askOnce().completion;
    expect(failureReasonOf(first, "team_xG")).toContain("environment-unreachable");
    expect(orchestrator.circuit_breakers.getState("TwoStrikes")).toEqual({
      status: "closed",
      consecutive_failures: 1,
    });

    const secondEvents: OracleOrchestratorEvent[] = [];
    await askOnce((event) => secondEvents.push(event)).completion;
    expect(CIRCUIT_BREAKER_FAILURE_THRESHOLD).toBe(2);
    expect(orchestrator.circuit_breakers.getState("TwoStrikes")).toEqual({
      status: "open",
      consecutive_failures: 2,
      cooldown_until_ms: 6_000,
    });
    expect(secondEvents.some((event) => event.type === "circuit-opened")).toBe(true);

    const skippedEvents: OracleOrchestratorEvent[] = [];
    const skipped = await askOnce((event) => skippedEvents.push(event)).completion;
    expect(calls).toBe(2);
    expect(statusOf(skipped, "team_xG")).toBe("exhausted");
    expect(skipped.circuit_breakers.TwoStrikes.status).toBe("open");
    expect(skippedEvents).toContainEqual(expect.objectContaining({
      type: "source-skipped",
      source_name: "TwoStrikes",
      reason: "circuit-open",
    }));

    now = 6_000;
    const afterCooldown = await askOnce().completion;
    expect(statusOf(afterCooldown, "team_xG")).toBe("observed");
    expect(calls).toBe(3);
    expect(orchestrator.circuit_breakers.getState("TwoStrikes")).toEqual({
      status: "closed",
      consecutive_failures: 0,
    });
  });

  it("runs a diagnostic provider walk without consuming an open circuit", async () => {
    let calls = 0;
    const source = mockSource({
      source_name: "DiagnosticCircuit",
      supports: ["team_xG"],
      fetch: async (request) => {
        calls += 1;
        return observationsFor(request, "DiagnosticCircuit");
      },
    });
    const orchestrator = createUniversalAskOrchestrator({
      cooldown_ms: 5_000,
      now: () => 1_000,
    });
    orchestrator.circuit_breakers.recordFailure(source.source_name);
    orchestrator.circuit_breakers.recordFailure(source.source_name);
    expect(orchestrator.circuit_breakers.canAttempt(source.source_name)).toBe(false);

    await runDiagnosticReadOnly("live", async () => {
      const result = await orchestrator.ask(
        { fixture: FIXTURE, requested_fields: ["team_xG"] },
        [source],
        { global_deadline_ms: 500 },
      ).completion;
      expect(statusOf(result, "team_xG")).toBe("observed");
    });

    expect(calls).toBe(1);
    expect(orchestrator.circuit_breakers.getState(source.source_name)).toEqual({
      status: "open",
      consecutive_failures: 2,
      cooldown_until_ms: 6_000,
    });
  });

  it("tracks an adapter that settles after its source timeout", async () => {
    let finish!: (response: MockSourceAdapterResponse) => void;
    const source = mockSource({
      source_name: "LateDiagnosticSource",
      supports: ["team_xG"],
      timeout_ms: 5,
      fetch: () => new Promise<MockSourceAdapterResponse>((resolve) => { finish = resolve; }),
    });
    const orchestrator = createUniversalAskOrchestrator();

    await runDiagnosticReadOnly("live", async () => {
      const handle = orchestrator.ask(
        { fixture: FIXTURE, requested_fields: ["team_xG"] },
        [source],
        { global_deadline_ms: 20 },
      );
      await handle.completion;
      expect(countPendingDiagnosticBackgroundWork()).toBe(1);
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "oracle-source", status: "pending" }),
      }));

      finish({ kind: "failure", reason: "timeout" });
      await expect(waitForDiagnosticBackgroundWork(100)).resolves.toBe(true);
      expect(countPendingDiagnosticBackgroundWork()).toBe(0);
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "oracle-source", status: "settled" }),
      }));
    });
  });

  it.each(["provider-no-data", "identity-mismatch"] as const)(
    "does not open a provider circuit for fixture-level %s responses",
    async (reason) => {
      let calls = 0;
      const source = mockSource({
        source_name: `FixtureLevel-${reason}`,
        supports: ["team_xG"],
        fetch: async () => {
          calls += 1;
          return { kind: "failure" as const, reason };
        },
      });
      const orchestrator = createUniversalAskOrchestrator();
      const askOnce = () => orchestrator.ask(
        { fixture: FIXTURE, requested_fields: ["team_xG"] },
        [source],
        { global_deadline_ms: 50 },
      );

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const result = await askOnce().completion;
        expect(statusOf(result, "team_xG")).toBe("exhausted");
      }

      expect(calls).toBe(3);
      expect(orchestrator.circuit_breakers.getState(source.source_name)).toEqual({
        status: "closed",
        consecutive_failures: 0,
      });
    },
  );

  it("publishes fast v1 evidence, opens a second provider circuit, then enriches to v2", async () => {
    const events: OracleOrchestratorEvent[] = [];
    const versions: number[] = [];
    const orchestrator = createUniversalAskOrchestrator({ now: () => 1_000 });
    orchestrator.circuit_breakers.recordFailure("FlakyXGA");

    const fastXG = mockSource({
      source_name: "FastXG",
      supports: ["team_xG"],
      fetch: async (request) => observationsFor(request, "FastXG"),
    });
    const flakyXGA = mockSource({
      source_name: "FlakyXGA",
      supports: ["team_xGA"],
      fetch: async () => ({ kind: "failure", reason: "environment-unreachable" }),
    });

    let notifySlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      notifySlowStarted = resolve;
    });
    let resolveSlow!: (response: MockSourceAdapterResponse) => void;
    const slowResponse = new Promise<MockSourceAdapterResponse>((resolve) => {
      resolveSlow = resolve;
    });
    const slowXGA = mockSource({
      source_name: "SlowXGA",
      supports: ["team_xGA"],
      speed_tier: "slow",
      fetch: () => {
        notifySlowStarted();
        return slowResponse;
      },
    });

    const handle = orchestrator.ask(REQUEST, [fastXG, flakyXGA, slowXGA], {
      global_deadline_ms: 1_000,
      on_event: (event) => events.push(event),
      on_version: (result) => versions.push(result.version),
    });
    const initial = await handle.initial;

    expect(initial.version).toBe(1);
    expect(statusOf(initial, "team_xG")).toBe("observed");
    expect(statusOf(initial, "team_xGA")).toBe("unresolved");
    expect(failureReasonOf(initial, "team_xGA")).toContain("environment-unreachable");
    expect(initial.circuit_breakers.FlakyXGA).toMatchObject({
      status: "open",
      consecutive_failures: 2,
    });

    await slowStarted;
    resolveSlow({
      kind: "observations",
      observations: [makeObservation("team_xGA", "SlowXGA")],
    });
    const completed = await handle.completion;

    expect(completed.version).toBe(2);
    expect(statusOf(completed, "team_xGA")).toBe("observed");
    expect(versions).toEqual([1, 2]);
    expect(events.some((event) => event.type === "circuit-opened" &&
      event.source_name === "FlakyXGA" && event.consecutive_failures === 2,
    )).toBe(true);
    expect(events.map((event) => event.type)).toContain("version-published");
  });

  it.each(SOURCE_FAILURE_REASONS)(
    "maps %s to exhausted after its eligible source is resolved",
    async (reason) => {
      vi.useFakeTimers();
      const source = sourceForFailure(reason, `Exhausted-${reason}`);
      const orchestrator = createUniversalAskOrchestrator();
      const handle = orchestrator.ask({
        fixture: FIXTURE,
        requested_fields: ["team_xG"],
      }, [source], { global_deadline_ms: 50 });

      if (reason === "timeout") await vi.advanceTimersByTimeAsync(5);
      const result = await handle.completion;

      expect(statusOf(result, "team_xG")).toBe("exhausted");
      expect(failureReasonOf(result, "team_xG")).toContain(reason);
    },
  );

  it.each(SOURCE_FAILURE_REASONS)(
    "maps %s to deferred when the initial deadline leaves eligible fallback work",
    async (reason) => {
      vi.useFakeTimers();
      const failingSource = sourceForFailure(reason, `Deferred-${reason}`);
      const blocker = mockSource({
        source_name: `Blocker-${reason}`,
        supports: ["team_xG"],
        timeout_ms: 100,
        fetch: () => new Promise<MockSourceAdapterResponse>(() => undefined),
      });
      const fallback = mockSource({
        source_name: `Fallback-${reason}`,
        supports: ["team_xG"],
        speed_tier: "slow",
        fetch: async () => ({ kind: "observations", observations: [] }),
      });
      const orchestrator = createUniversalAskOrchestrator();
      const handle = orchestrator.ask({
        fixture: FIXTURE,
        requested_fields: ["team_xG"],
      }, [failingSource, blocker, fallback], { global_deadline_ms: 20 });

      await vi.advanceTimersByTimeAsync(20);
      const initial = await handle.initial;
      expect(initial.initial_deadline_expired).toBe(true);
      expect(statusOf(initial, "team_xG")).toBe("deferred");
      expect(failureReasonOf(initial, "team_xG")).toContain(reason);

      // Let the bounded blocker timeout and later fallback wave finish cleanly.
      await vi.runOnlyPendingTimersAsync();
      await handle.completion;
    },
  );
});

function sourceForFailure(
  reason: SourceFailureReason,
  sourceName: string,
): MockSourceAdapter {
  if (reason === "credential-unavailable") {
    return mockSource({
      source_name: sourceName,
      supports: ["team_xG"],
      credentials_available: false,
      fetch: async () => ({ kind: "failure", reason: "environment-unreachable" }),
    });
  }
  if (reason === "timeout") {
    return mockSource({
      source_name: sourceName,
      supports: ["team_xG"],
      timeout_ms: 5,
      fetch: () => new Promise<MockSourceAdapterResponse>(() => undefined),
    });
  }
  if (reason === "provider-no-data") {
    return mockSource({
      source_name: sourceName,
      supports: ["team_xG"],
      fetch: async () => ({ kind: "observations", observations: [] }),
    });
  }
  if (reason === "environment-unreachable" || reason === "provider-access-denied") {
    return mockSource({
      source_name: sourceName,
      supports: ["team_xG"],
      fetch: async () => ({ kind: "failure", reason }),
    });
  }
  return mockSource({
    source_name: sourceName,
    supports: ["team_xG"],
    fetch: async () => ({
      kind: "observations",
      observations: [makeObservation("team_xG", sourceName, { canonical_event_id: "wrong-event" })],
    }),
  });
}

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPythonSubprocessRunner,
  createQiuxiaoceAdapter,
  createSoccerdataAdapter,
  type PythonScraperFixtureContext,
} from "./pythonScraperAdapters";
import {
  createUniversalAskOrchestrator,
  MAX_SOURCE_TIMEOUT_MS,
  type MockSourceAdapter,
  type MockSourceAdapterResponse,
  type OracleOrchestratorEvent,
} from "./oracleOrchestrator";
import type { CanonicalFixtureIdentity } from "./oracleContract";
import { diagnosticObservations, runDiagnosticReadOnly } from "../diagnosticReadOnly";

const FIXTURE: CanonicalFixtureIdentity = {
  canonical_competition_id: "competition:eng-1",
  canonical_event_id: "event:eng-1:phase6-test",
  canonical_home_team_id: "team:eng-1:arsenal",
  canonical_away_team_id: "team:eng-1:chelsea",
};

const FIXTURE_CONTEXT: PythonScraperFixtureContext = {
  leagueSlug: "eng.1",
  eventId: "phase6-test",
  homeTeam: "Arsenal",
  awayTeam: "Chelsea",
  date: "2099-12-12T15:00:00Z",
  state: "pre",
};

const PUBLIC_STATS_RESPONSE = {
  measurement_basis: "season_average",
  as_of_date: "2026-12-05",
  sample_size: 9,
  home: {
    team_xG: { value: 1.53, measurement_basis: "season_average", sample_size: 9 },
  },
  away: {
    team_xG: { value: 1.16, measurement_basis: "season_average", sample_size: 9 },
  },
};

async function listenMockServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ endpoint: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => error ? rejectClose(error) : resolveClose());
    }),
  };
}

function adapterForTool(
  toolName: "soccerdata" | "qiuxiaoce",
  endpoint: string,
  options: { fallback_only?: boolean; fallback_on_http_status?: number } = {},
): MockSourceAdapter {
  const runner = createPythonSubprocessRunner(toolName, { endpoint: `${endpoint}/stats` });
  const adapterOptions = {
    supports: ["team_xG"] as const,
    runner,
    fixture_context: FIXTURE_CONTEXT,
    timeout_ms: MAX_SOURCE_TIMEOUT_MS,
    ...options,
  };
  return toolName === "soccerdata"
    ? createSoccerdataAdapter(adapterOptions)
    : createQiuxiaoceAdapter(adapterOptions);
}

async function runAsk(
  sources: readonly MockSourceAdapter[],
  events: OracleOrchestratorEvent[],
) {
  const handle = createUniversalAskOrchestrator().ask({
    fixture: FIXTURE,
    requested_fields: ["team_xG"],
  }, sources, {
    global_deadline_ms: 750,
    on_event: (event) => events.push(event),
  });
  return handle.completion;
}

describe("Python bypass subprocess adapters", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["soccerdata", "qiuxiaoce"] as const)(
    "executes bypass_%s.py, parses public JSON and adds python_scraper provenance",
    async (toolName) => {
      const mockServer = await listenMockServer((request, response) => {
        const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
        expect(url.searchParams.get("home")).toBe("Arsenal");
        expect(url.searchParams.get("away")).toBe("Chelsea");
        expect(url.searchParams.get("fields")).toBe("team_xG");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(PUBLIC_STATS_RESPONSE));
      });

      try {
        const events: OracleOrchestratorEvent[] = [];
        const result = await runAsk([adapterForTool(toolName, mockServer.endpoint)], events);
        const state = result.fields.team_xG;
        expect(state?.status).toBe("observed");
        if (state?.status !== "observed" && state?.status !== "conflicting") {
          throw new Error("Expected canonical observations from Python subprocess.");
        }
        expect(state.observations.map(({ value }) => value)).toEqual([1.53, 1.16]);
        expect(state.observations.map(({ provenance }) => provenance)).toEqual(expect.arrayContaining([
          expect.objectContaining({ source_name: toolName, fetch_method: "python_scraper" }),
        ]));
        expect(events.some((event) => event.type === "source-succeeded" && event.source_name === toolName)).toBe(true);
      } finally {
        await mockServer.close();
      }
    },
  );

  it("runs the actual Python bypass only after a primary REST adapter reports HTTP 403", async () => {
    const mockServer = await listenMockServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(PUBLIC_STATS_RESPONSE));
    });
    try {
      const events: OracleOrchestratorEvent[] = [];
      const primaryRestSource: MockSourceAdapter = {
        source_name: "API-Football",
        supports: ["team_xG"],
        speed_tier: "fast",
        reliability: 0.95,
        credentials_available: true,
        fetch: async (): Promise<MockSourceAdapterResponse> => ({
          kind: "failure",
          reason: "environment-unreachable",
          http_status: 403,
        }),
      };
      const bypass = adapterForTool("soccerdata", mockServer.endpoint, {
        fallback_only: true,
        fallback_on_http_status: 403,
      });
      const result = await runAsk([primaryRestSource, bypass], events);
      const trigger = events.find((event) => event.type === "fallback-triggered");

      expect(trigger).toMatchObject({
        type: "fallback-triggered",
        fallback_source_name: "soccerdata",
        http_status: 403,
        fields: ["team_xG"],
        trigger_sources: ["API-Football"],
      });
      expect(result.fields.team_xG?.status).toBe("observed");
      if (result.fields.team_xG?.status !== "observed" && result.fields.team_xG?.status !== "conflicting") {
        throw new Error("Expected the 403-triggered bypass to be ingested.");
      }
      expect(result.fields.team_xG.observations[0]?.provenance).toMatchObject({
        source_name: "soccerdata",
        fetch_method: "python_scraper",
      });
      if (trigger?.type === "fallback-triggered") {
        console.info(
          `[oracle][bypass] HTTP ${trigger.http_status} from ${trigger.trigger_sources.join(", ")}; ` +
          `invoking ${trigger.fallback_source_name} for ${trigger.fields.join(", ")}.`,
        );
      }
    } finally {
      await mockServer.close();
    }
  });

  it("does not invoke a configured Python runner inside a diagnostic scope", async () => {
    const runner = vi.fn();
    const adapter = createSoccerdataAdapter({
      supports: ["team_xG"],
      runner,
    });

    await runDiagnosticReadOnly("live", async () => {
      const result = await adapter.fetch(
        { fixture: FIXTURE, fields: ["team_xG"] },
        { signal: new AbortController().signal },
      );
      expect(result).toEqual({ kind: "failure", reason: "environment-unreachable" });
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.subprocess_blocked",
        data: { source: "soccerdata" },
      }));
    });

    expect(runner).not.toHaveBeenCalled();
  });

  it("uses a 30-second default budget for Python provider adapters", () => {
    const adapter = createSoccerdataAdapter({
      supports: ["team_xG"],
      runner: vi.fn(),
    });

    expect(adapter.timeout_ms).toBe(30_000);
  });

  it("returns a structured 403 JSON failure without retrying or disguising the denial", async () => {
    let requests = 0;
    const mockServer = await listenMockServer((_request, response) => {
      requests += 1;
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("Forbidden");
    });
    try {
      const runner = createPythonSubprocessRunner("qiuxiaoce", {
        endpoint: `${mockServer.endpoint}/stats`,
      });
      const result = await runner({
        fixture: FIXTURE,
        fields: ["team_xG"],
        fixture_context: FIXTURE_CONTEXT,
        signal: new AbortController().signal,
      });
      expect(result).toEqual({
        kind: "failure",
        reason: "environment-unreachable",
        http_status: 403,
      });
      expect(requests).toBe(1);
    } finally {
      await mockServer.close();
    }
  });
});

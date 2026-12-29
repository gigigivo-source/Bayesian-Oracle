import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTERED_SOURCES } from "./index";
import { getOracleSourceCatalog, ORACLE_SOURCE_CATALOG } from "../oracleSourceCatalog";
import {
  getOracleCanonicalSourceHandler,
  createConfiguredOracleCanonicalStatsAdapters,
  getOracleCanonicalSourceHandlerStatuses,
  ORACLE_CANONICAL_SOURCE_HANDLERS,
} from "./canonical";

const sourceEnv = "ORACLE_SOURCE_FOTMOB_LIVE_API_URL";
const tokenEnv = "ORACLE_SOURCE_FOTMOB_LIVE_API_TOKEN";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("canonical multi-feed source handlers", () => {
  it("registers a handler for every audited source, without changing the stats-only registry", () => {
    const handlerIds = Object.keys(ORACLE_CANONICAL_SOURCE_HANDLERS);
    expect(handlerIds).toHaveLength(ORACLE_SOURCE_CATALOG.length);
    expect(handlerIds).toEqual(expect.arrayContaining(ORACLE_SOURCE_CATALOG.map(({ id }) => id)));
    expect(new Set(handlerIds).size).toBe(handlerIds.length);
    expect(Object.values(ORACLE_CANONICAL_SOURCE_HANDLERS).every((handler) => typeof handler.fetch === "function")).toBe(true);

    const nativeStats = getOracleCanonicalSourceHandlerStatuses()
      .filter(({ kind }) => kind === "native-match-stats")
      .map(({ source_id }) => getOracleSourceCatalog()
        .find((source) => source.id === source_id)?.canonical_source_name);
    expect(nativeStats).toEqual(REGISTERED_SOURCES);
    expect(getOracleSourceCatalog().filter(({ canonical_stats }) => canonical_stats.state === "handler-registered"))
      .toHaveLength(REGISTERED_SOURCES.length);
  });

  it("returns an explicit not-configured result without making a request", async () => {
    vi.stubEnv(sourceEnv, "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const handler = getOracleCanonicalSourceHandler("fotmob-live-api");
    expect(handler?.status()).toBe("endpoint-unconfigured");

    const result = await handler!.fetch({ feed: "match-context", query: { event_id: "123" } });
    expect(result).toMatchObject({
      status: "not-configured",
      source_id: "fotmob-live-api",
      feed: "match-context",
      required_env: sourceEnv,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the normalized per-source sidecar contract and keeps tokens out of the request URL", async () => {
    vi.stubEnv(sourceEnv, "https://sidecar.example.test/fotmob");
    vi.stubEnv(tokenEnv, "sidecar-secret");
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        source_id: body.source_id,
        feed: body.feed,
        data: { fixture: "match-context", status: "ready" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const handler = getOracleCanonicalSourceHandler("fotmob-live-api");
    expect(handler?.status()).toBe("configured-endpoint");
    const result = await handler!.fetch({ feed: "match-context", query: { event_id: "123" } });

    expect(result).toMatchObject({
      status: "ok",
      source_id: "fotmob-live-api",
      feed: "match-context",
      data: { fixture: "match-context", status: "ready" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("https://sidecar.example.test/fotmob");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer sidecar-secret");
    expect(String(url)).not.toContain("sidecar-secret");
  });

  it("prevents a handler from answering a feed it does not own", async () => {
    const handler = getOracleCanonicalSourceHandler("the-odds-api");
    const result = await handler!.fetch({ feed: "standings" });
    expect(result).toMatchObject({
      status: "not-applicable",
      source_id: "the-odds-api",
      feed: "standings",
    });
  });

  it("dispatches Bzzoiro odds through its native consensus feed handler", async () => {
    vi.stubEnv("BZOOIRO_KEY", "test-token");
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/events/?")) {
        return Response.json({ results: [{
          id: 771122,
          event_date: "2026-12-28T19:45:00Z",
          home_team: "Arsenal",
          away_team: "Chelsea",
        }] });
      }
      if (url.includes("/odds/?")) {
        return Response.json({ results: [{
          market: "1x2",
          outcome: "HOME",
          outcome_name: "Home",
          bookmaker_slug: "consensus",
          bookmaker_name: "Consensus",
          decimal_odds: 2.1,
        }] });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const handler = getOracleCanonicalSourceHandler("bzzoiro");
    const result = await handler!.fetch({
      feed: "market-odds",
      match: {
        leagueSlug: "eng.1",
        eventId: "espn:canonical-bzzoiro-1",
        homeTeam: "Arsenal",
        awayTeam: "Chelsea",
        date: "2026-12-28T19:45:00Z",
        state: "pre",
      },
    });

    expect(result).toMatchObject({
      status: "ok",
      source_id: "bzzoiro",
      feed: "market-odds",
      data: {
        event_id: "771122",
        quotes: [{
          bookmaker: "Consensus",
          odds: 2.1,
          provider: "Bzzoiro",
          attribution: "provider-consensus",
        }],
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dispatches ESPN market odds from its native pickcenter feed with decimal prices and provider attribution", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe(
        "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/summary?event=401879288",
      );
      return Response.json({
        pickcenter: [
          {
            provider: { name: "Book A" },
            moneyline: {
              home: { close: { odds: "110" } },
              draw: { close: { odds: "220" } },
              away: { close: { odds: "-250" } },
            },
          },
          {
            moneyline: { home: { close: { odds: "-100" } } },
          },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const handler = getOracleCanonicalSourceHandler("espn");
    const result = await handler!.fetch({
      feed: "market-odds",
      match: {
        leagueSlug: "eng.1",
        eventId: "espn:401879288",
        homeTeam: "Arsenal",
        awayTeam: "Chelsea",
        date: "2026-12-28T19:45:00Z",
        state: "pre",
      },
    });

    expect(result).toMatchObject({
      status: "ok",
      source_id: "espn",
      feed: "market-odds",
      data: {
        event_id: "401879288",
        quotes: [
          { provider: "ESPN", provider_name: "Book A", attribution: "espn-pickcenter", selection: "Home", odds: 2.1, odds_format: "decimal" },
          { provider: "ESPN", provider_name: "Book A", attribution: "espn-pickcenter", selection: "Draw", odds: 3.2, odds_format: "decimal" },
          { provider: "ESPN", provider_name: "Book A", attribution: "espn-pickcenter", selection: "Away", odds: 1.4, odds_format: "decimal" },
          { provider: "ESPN", provider_name: null, selection: "Home", odds: 2 },
        ],
      },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not send a non-ESPN event ID to the ESPN pickcenter endpoint", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const handler = getOracleCanonicalSourceHandler("espn");

    const result = await handler!.fetch({
      feed: "market-odds",
      match: {
        leagueSlug: "eng.1",
        eventId: "apif:401879288",
        homeTeam: "Arsenal",
        awayTeam: "Chelsea",
        date: "2026-12-28T19:45:00Z",
      },
    });

    expect(result).toMatchObject({ status: "not-applicable", source_id: "espn" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("adds configured canonical-stat sidecars to the Oracle adapter pool only for declared metrics", async () => {
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_URL", "https://sidecar.example.test/fotmob-stats");
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_TOKEN", "private-token");
    vi.stubEnv("ORACLE_SOURCE_FOTMOB_LIVE_API_METRICS", "team_xG,team_xGA,not_a_metric");
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        source_id: body.source_id,
        feed: body.feed,
        data: {
          kind: "observations",
          observations: [{
            metric: "team_xG",
            value: 1.25,
            unit: "goals",
            measurement_basis: "match_observation",
            subject: {
              entity_type: "team",
              canonical_team_id: "team:eng-1:arsenal",
              canonical_competition_id: "competition:eng-1",
              canonical_event_id: "event:eng-1:123",
              home_away_orientation: "home",
            },
            provenance: {
              source_name: "untrusted-sidecar-name",
              timestamp: "2026-12-12T00:00:00.000Z",
              as_of_date: "2026-12-12",
              measurement_basis: "match_observation",
              sample_size: 1,
            },
          }],
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const adapters = createConfiguredOracleCanonicalStatsAdapters({
      leagueSlug: "eng.1",
      eventId: "123",
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      date: "2026-12-12",
      state: "post",
    });
    const adapter = adapters.find(({ source_name }) => source_name === "fotmob-live-api");
    expect(adapter?.supports).toEqual(["team_xG", "team_xGA"]);
    expect(adapter?.timeout_ms).toBe(30_000);
    expect(adapters.some(({ source_name }) => source_name === "fotmob-live-api")).toBe(true);

    const response = await adapter!.fetch({
      fixture: {
        canonical_competition_id: "competition:eng-1",
        canonical_event_id: "event:eng-1:123",
        canonical_home_team_id: "team:eng-1:arsenal",
        canonical_away_team_id: "team:eng-1:chelsea",
      },
      fields: ["team_xG"],
    }, { signal: new AbortController().signal });
    expect(response).toMatchObject({
      kind: "observations",
      observations: [{ provenance: { source_name: "fotmob-live-api" } }],
      http_status: 200,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer private-token");
  });
});

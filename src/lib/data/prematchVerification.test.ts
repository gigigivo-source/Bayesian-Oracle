import { describe, expect, it } from "vitest";
import { emptyCanonicalMatchStats } from "./types";
import type { StatsFieldSources } from "./aggregator";
import { buildAdvancedStatProof, redactProofText, redactProofUrl } from "./prematchVerification";

const query = {
  leagueSlug: "eng.1",
  eventId: "verification-fixture",
  homeTeam: "Home FC",
  awayTeam: "Away FC",
  date: "2026-12-05T15:00:00Z",
  state: "pre" as const,
};

function fieldSources(): StatsFieldSources {
  return { home: {}, away: {} };
}

describe("pre-match advanced-stat proof", () => {
  it("passes with one advanced field when both team values have exact sources", () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.shots = 13;
    stats.away.shots = 8;
    const sources = fieldSources();
    sources.home.shots = "API-Football";
    sources.away.shots = "SportScore";

    const proof = buildAdvancedStatProof(stats, sources);

    expect(proof).toMatchObject({
      passed: true,
      field: "shots",
      home: { value: 13, source: "API-Football" },
      away: { value: 8, source: "SportScore" },
    });
    expect(proof.candidates).toHaveLength(4);
  });

  it("does not pass on a populated field when either side lacks attribution", () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.xg = 1.4;
    stats.away.xg = 0.9;
    const sources = fieldSources();
    sources.home.xg = "OpenFootAPI";

    const proof = buildAdvancedStatProof(stats, sources);

    expect(proof.passed).toBe(false);
    expect(proof.field).toBeNull();
    expect(proof.candidates[0]).toMatchObject({
      field: "xg",
      home: { value: 1.4, source: "OpenFootAPI" },
      away: { value: 0.9, source: null },
    });
  });

  it("rejects invalid values and generic source labels", () => {
    const stats = emptyCanonicalMatchStats(query);
    stats.home.xg = -0.1;
    stats.away.xg = 1.1;
    stats.home.corners = Number.NaN;
    stats.away.corners = 4;
    const sources = fieldSources();
    sources.home.xg = "API-Football";
    sources.away.xg = "API-Football";
    sources.home.corners = "mixed";
    sources.away.corners = "Highlightly";

    const proof = buildAdvancedStatProof(stats, sources);

    expect(proof.passed).toBe(false);
    expect(proof.candidates).toMatchObject([
      { field: "xg", home: { value: null, source: "API-Football" } },
      { field: "shots", home: { value: null, source: null } },
      { field: "shotsOnTarget", home: { value: null, source: null } },
      { field: "corners", home: { value: null, source: null } },
    ]);
  });
});

describe("redactProofUrl", () => {
  it("redacts query credentials, credentials in user info, and TheSportsDB path keys", () => {
    const url = redactProofUrl(
      "https://user:pass@example.test/api/v1/json/private-key/eventsseason.php?season=2026&api_key=query-secret&token=token-secret",
    );

    expect(url).toContain("https://REDACTED:REDACTED@example.test/");
    expect(url).toContain("/api/v1/json/REDACTED/eventsseason.php");
    expect(url).toContain("season=2026");
    expect(url).toContain("api_key=REDACTED");
    expect(url).toContain("token=REDACTED");
    expect(url).not.toContain("private-key");
    expect(url).not.toContain("query-secret");
    expect(url).not.toContain("token-secret");
  });

  it("returns a safe placeholder for malformed URLs", () => {
    expect(redactProofUrl("not a url")).toBe("[invalid URL]");
  });

  it("redacts credential values echoed in provider diagnostics", () => {
    expect(redactProofText("request failed: Bearer token-secret; api_key=query-secret", ["private-sidecar-token"]))
      .toBe("request failed: Bearer REDACTED; api_key=REDACTED");
    expect(redactProofText("private-sidecar-token is invalid", ["private-sidecar-token"]))
      .toBe("REDACTED is invalid");
  });

  it("scrubs authorization, provider-specific key headers, JSON credentials, URL user info, and encoded secrets", () => {
    const result = redactProofText(
      'Authorization: Bearer auth-secret; x-apisports-key=api-secret; {"password":"quoted-secret"}; https://user:pass@example.test/path; value=literal%2Bsecret',
      ["literal+secret"],
    );

    expect(result).not.toMatch(/auth-secret|api-secret|quoted-secret|user:pass|literal(?:%2B|\+)secret/i);
    expect(result).toContain("Authorization: REDACTED;");
    expect(result).toContain("x-apisports-key=REDACTED");
    expect(result).toContain('"password":"REDACTED"');
    expect(result).toContain("https://REDACTED@example.test/path");
  });
});

import { describe, expect, it, vi, afterEach } from "vitest";
import {
  fetchUpcomingFixtureOdds,
  parseFixtureDate,
  parseFixturesCsv,
} from "./football-data-fixtures";

const HEADER =
  "Div,Date,Time,HomeTeam,AwayTeam,Referee,B365H,B365D,B365A,PPH,PPD,PPA,AvgH,AvgD,AvgA,MaxH,MaxD,MaxA";

/** A minimal fixtures.csv with one E0 row and one foreign-division row. */
const SAMPLE = [
  HEADER,
  "B1,27/11/2026,19:45,Oud-Heverlee Leuven,Kortrijk,,1.95,3.6,3.6,1.91,3.5,3.3,1.95,3.58,3.45,2,3.66,3.6",
  "E0,28/11/2026,15:00,Man United,Brentford,,2.1,3.75,3.25,2.05,3.6,3.25,2.09,3.7,3.17,2.15,3.8,3.25",
  "E0,29/11/2026,12:00,Everton,Liverpool,,4.5,3.8,1.75,4.5,3.75,1.75,4.33,3.78,1.76,4.5,3.9,1.8",
].join("\r\n");

describe("football-data fixtures — date parsing", () => {
  it("converts DD/MM/YYYY to ISO", () => {
    expect(parseFixtureDate("27/11/2026")).toBe("2026-11-27");
    expect(parseFixtureDate("1/2/2027")).toBe("2027-02-01");
  });

  it("rejects anything that is not a date", () => {
    expect(parseFixtureDate("")).toBeNull();
    expect(parseFixtureDate(undefined)).toBeNull();
    expect(parseFixtureDate("2026-11-27")).toBeNull();
  });
});

describe("football-data fixtures — CSV parsing", () => {
  it("keeps only the requested division", () => {
    const rows = parseFixturesCsv(SAMPLE, "E0");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.homeTeam)).toEqual(["Man United", "Everton"]);
  });

  it("reads the B365 line, dates and teams", () => {
    const [first] = parseFixturesCsv(SAMPLE, "E0");
    expect(first).toMatchObject({
      division: "E0",
      date: "2026-11-28",
      homeTeam: "Man United",
      awayTeam: "Brentford",
      home: 2.1,
      draw: 3.75,
      away: 3.25,
      source: "B365",
    });
  });

  it("returns nothing for a division with no fixtures", () => {
    expect(parseFixturesCsv(SAMPLE, "E3")).toEqual([]);
  });

  it("falls back to the next book when B365 is blank", () => {
    const csv = [
      HEADER,
      "E0,28/11/2026,15:00,Arsenal,Chelsea,,,,,2.05,3.4,4.1,2.02,3.5,4.3,2.1,3.6,4.4",
    ].join("\r\n");
    const [row] = parseFixturesCsv(csv, "E0");
    expect(row.source).toBe("PP");
    expect(row).toMatchObject({ home: 2.05, draw: 3.4, away: 4.1 });
  });

  it("skips a fixture no book prices completely", () => {
    const csv = [
      HEADER,
      "E0,28/11/2026,15:00,Arsenal,Chelsea,,,,,,,,,,,,,",
    ].join("\r\n");
    expect(parseFixturesCsv(csv, "E0")).toEqual([]);
  });

  it("survives a document with no price columns at all", () => {
    const csv = ["Div,Date,HomeTeam,AwayTeam", "E0,28/11/2026,Arsenal,Chelsea"].join("\r\n");
    expect(parseFixturesCsv(csv, "E0")).toEqual([]);
  });

  it("survives empty input", () => {
    expect(parseFixturesCsv("", "E0")).toEqual([]);
  });
});

describe("football-data fixtures — fetching", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns [] for a league with no division mapping", async () => {
    await expect(fetchUpcomingFixtureOdds("esp.1")).resolves.toEqual([]);
  });

  it("parses a successful response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(SAMPLE, { status: 200 })),
    );
    const rows = await fetchUpcomingFixtureOdds("eng.1");
    expect(rows).toHaveLength(2);
  });

  it("degrades to [] when the host errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 503 })),
    );
    await expect(fetchUpcomingFixtureOdds("eng.1")).resolves.toEqual([]);
  });

  it("degrades to [] when the network throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    await expect(fetchUpcomingFixtureOdds("eng.1")).resolves.toEqual([]);
  });
});

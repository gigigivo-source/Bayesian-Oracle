import { describe, expect, it } from "vitest";
import { parseFixtureDate, parseFixturesCsv } from "./football-data-fixtures";

const HEADER = "Div,Date,Time,HomeTeam,AwayTeam,Referee,B365H,B365D,B365A,AvgH,AvgD,AvgA";
const SAMPLE = [
  HEADER,
  "B1,27/11/2026,19:45,Oud-Heverlee Leuven,Kortrijk,,1.95,3.6,3.6,1.95,3.58,3.45",
  "E0,28/11/2026,15:00,Man United,Brentford,,2.1,3.75,3.25,2.09,3.7,3.17",
  "E0,29/11/2026,12:00,Everton,Liverpool,,4.5,3.8,1.75,4.33,3.78,1.76",
].join("\r\n");

describe("football-data fixture CSV parser — date parsing", () => {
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

describe("football-data fixture CSV parser — identity only", () => {
  it("keeps only the requested division and returns no bookmaker prices", () => {
    const fixtures = parseFixturesCsv(SAMPLE, "E0");
    expect(fixtures).toEqual([
      { division: "E0", date: "2026-11-28", homeTeam: "Man United", awayTeam: "Brentford" },
      { division: "E0", date: "2026-11-29", homeTeam: "Everton", awayTeam: "Liverpool" },
    ]);
    expect(JSON.stringify(fixtures)).not.toMatch(/B365|odds|price/i);
  });

  it("parses fixture identity when the CSV has no price columns", () => {
    const csv = ["Div,Date,HomeTeam,AwayTeam", "E0,28/11/2026,Arsenal,Chelsea"].join("\n");
    expect(parseFixturesCsv(csv, "E0")).toEqual([
      { division: "E0", date: "2026-11-28", homeTeam: "Arsenal", awayTeam: "Chelsea" },
    ]);
  });

  it("returns nothing for a division with no fixtures or a missing identity column", () => {
    expect(parseFixturesCsv(SAMPLE, "E3")).toEqual([]);
    expect(parseFixturesCsv("Div,Date,HomeTeam\nE0,28/11/2026,Arsenal", "E0")).toEqual([]);
  });

  it("survives empty input", () => {
    expect(parseFixturesCsv("", "E0")).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { parseDiagnosticProbeArgs } from "./diagnosticProbeOptions";

describe("diagnostic probe arguments", () => {
  it("keeps the default fixture when no selector is supplied", () => {
    expect(parseDiagnosticProbeArgs([])).toEqual({
      kind: "run",
      options: { team: null, eventId: null },
    });
  });

  it("accepts team and exact event selectors in either argument form", () => {
    expect(parseDiagnosticProbeArgs(["--team", "Tottenham Hotspur"])).toEqual({
      kind: "run",
      options: { team: "Tottenham Hotspur", eventId: null },
    });
    expect(parseDiagnosticProbeArgs(["--event-id=ESP-test"])).toEqual({
      kind: "run",
      options: { team: null, eventId: "ESP-test" },
    });
    expect(parseDiagnosticProbeArgs(["--team=Spurs", "--event-id", "ESP-test"])).toEqual({
      kind: "run",
      options: { team: "Spurs", eventId: "ESP-test" },
    });
  });

  it("fails closed for unknown, missing, and duplicate arguments", () => {
    expect(parseDiagnosticProbeArgs(["--bogus"])).toMatchObject({ kind: "error" });
    expect(parseDiagnosticProbeArgs(["--team"])).toMatchObject({ kind: "error" });
    expect(parseDiagnosticProbeArgs(["--team="])).toMatchObject({ kind: "error" });
    expect(parseDiagnosticProbeArgs(["--team", "Spurs", "--team", "Tottenham"])).toMatchObject({
      kind: "error",
      error: "Duplicate argument: --team",
    });
  });

  it("treats help as a separate non-database operation", () => {
    expect(parseDiagnosticProbeArgs(["--help"])).toEqual({ kind: "help" });
  });
});

export interface DiagnosticProbeOptions {
  team: string | null;
  eventId: string | null;
}

export type DiagnosticProbeParseResult =
  | { kind: "run"; options: DiagnosticProbeOptions }
  | { kind: "help" }
  | { kind: "error"; error: string };

export const DIAGNOSTIC_PROBE_USAGE = `Usage:
  npx tsx scripts/diagnose-match-leaders.ts
  npx tsx scripts/diagnose-match-leaders.ts --team "Tottenham Hotspur"
  npx tsx scripts/diagnose-match-leaders.ts --event-id "<event-id>"

The default selects Brighton & Hove Albion vs Manchester United, MW19.
--team matches either side of a fixture. --event-id selects an exact event.
Supplying both requires both selectors to identify the same event.
Requires DATABASE_URL; the JSON report is written to stdout.`;

function requiredValue(
  args: readonly string[],
  index: number,
  inlineValue: string | null,
  option: string,
): { value: string; nextIndex: number } {
  if (inlineValue !== null) {
    const value = inlineValue.trim();
    if (!value) throw new Error(`${option} requires a non-empty value.`);
    return { value, nextIndex: index };
  }
  const next = args[index + 1];
  if (!next || next.startsWith("-")) {
    throw new Error(`${option} requires a value.`);
  }
  const value = next.trim();
  if (!value) throw new Error(`${option} requires a non-empty value.`);
  return { value, nextIndex: index + 1 };
}

/** Parse only explicit selectors; never guess a fixture from a partial name. */
export function parseDiagnosticProbeArgs(
  args: readonly string[],
): DiagnosticProbeParseResult {
  const options: DiagnosticProbeOptions = { team: null, eventId: null };
  let help = false;

  try {
    for (let index = 0; index < args.length; index += 1) {
      const argument = args[index]!;
      if (argument === "--help" || argument === "-h") {
        help = true;
        continue;
      }

      const equals = argument.indexOf("=");
      const option = equals === -1 ? argument : argument.slice(0, equals);
      if (option !== "--team" && option !== "--event-id") {
        return { kind: "error", error: `Unknown argument: ${argument}` };
      }
      const inlineValue = equals === -1 ? null : argument.slice(equals + 1);
      const parsed = requiredValue(args, index, inlineValue, option);
      index = parsed.nextIndex;
      const key = option === "--team" ? "team" : "eventId";
      if (options[key] !== null) {
        return { kind: "error", error: `Duplicate argument: ${option}` };
      }
      options[key] = parsed.value;
    }
  } catch (error) {
    return {
      kind: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (help) return { kind: "help" };
  return { kind: "run", options };
}

import { describe, expect, it } from "vitest";
import { hasImmutableMutationCoverage } from "./immutableTrigger";

function triggerDefinition(events: string): string {
  return `CREATE TRIGGER v8_causal_snapshots_immutable_trg BEFORE ${events} ON public.v8_causal_snapshots FOR EACH ROW EXECUTE FUNCTION reject_v8_causal_snapshot_mutation()`;
}

describe("immutable V8 trigger definition validation", () => {
  it("accepts both event orders, including the live Neon definition", () => {
    expect(hasImmutableMutationCoverage(triggerDefinition("UPDATE OR DELETE"))).toBe(true);
    expect(hasImmutableMutationCoverage(triggerDefinition("DELETE OR UPDATE"))).toBe(true);
    expect(hasImmutableMutationCoverage(triggerDefinition("INSERT OR DELETE OR UPDATE"))).toBe(true);
  });

  it("normalizes multiline definitions", () => {
    const definition = `CREATE TRIGGER v8_causal_snapshots_immutable_trg\n  BEFORE DELETE\n  OR UPDATE\n  ON public.v8_causal_snapshots\n  FOR EACH ROW EXECUTE FUNCTION reject_v8_causal_snapshot_mutation()`;
    expect(hasImmutableMutationCoverage(definition)).toBe(true);
  });

  it("fails closed for incomplete or non-immutable coverage", () => {
    expect(hasImmutableMutationCoverage(triggerDefinition("UPDATE"))).toBe(false);
    expect(hasImmutableMutationCoverage(triggerDefinition("DELETE"))).toBe(false);
    expect(hasImmutableMutationCoverage(triggerDefinition("UPDATE OF payload OR DELETE"))).toBe(false);
    expect(hasImmutableMutationCoverage(triggerDefinition("DELETE OR UPDATE OF payload"))).toBe(false);
    expect(hasImmutableMutationCoverage(triggerDefinition("UPDATE OR DELETE").replace("BEFORE", "AFTER"))).toBe(false);
    const conditional = triggerDefinition("UPDATE OR DELETE").replace(" FOR EACH ROW ", " FOR EACH ROW WHEN (true) ");
    expect(hasImmutableMutationCoverage(conditional)).toBe(false);
  });
});

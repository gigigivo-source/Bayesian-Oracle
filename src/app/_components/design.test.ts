import { describe, expect, it } from "vitest";
import {
  CARD_ACCENT_ORDER,
  CARD_GLASS,
  CARD_GLASS_SKIN,
} from "./design";

describe("fixture card glass styling", () => {
  it("retains the existing border and translucent gradient skins", () => {
    expect(CARD_GLASS).toContain("border-t-2");
    expect(CARD_GLASS).toContain("shadow-lg");

    for (const accent of CARD_ACCENT_ORDER) {
      const skin = CARD_GLASS_SKIN[accent];
      expect(skin, `${accent} gradient`).toContain("bg-gradient-to-br");
      expect(skin, `${accent} top border`).toContain(`border-t-${accent}-400/60`);
      expect(skin).toContain("via-slate-950/40 to-slate-950/55");
      expect(skin).toContain(`hover:from-${accent}-400/[0.20]`);
    }
  });
});

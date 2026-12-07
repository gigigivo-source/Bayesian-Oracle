import { describe, expect, it } from "vitest";
import {
  CARD_ACCENT_ORDER,
  CARD_GLASS_SKIN,
  GLASS_DROPDOWN,
  GLASS_PANEL,
  GLASS_PILL_CONTAINER,
} from "./design";

describe("opaque feed surfaces", () => {
  it("keeps every fixture card background solid and free of blur", () => {
    for (const accent of CARD_ACCENT_ORDER) {
      const skin = CARD_GLASS_SKIN[accent];
      expect(skin, `${accent} base background`).toContain("bg-[#0a0c12]");
      expect(skin, `${accent} hover background`).toContain("hover:bg-[#11141d]");
      expect(skin).not.toMatch(/\bbg-gradient\b|\bfrom-|\bvia-|\bto-|\bbackdrop-blur\b/);
      expect(skin).not.toMatch(/\bbg-[^\s]+\//);
    }
  });

  it("keeps reusable home chrome backgrounds solid and unblurred", () => {
    for (const surface of [GLASS_PANEL, GLASS_PILL_CONTAINER, GLASS_DROPDOWN]) {
      expect(surface).not.toMatch(/\bbg-gradient\b|\bbackdrop-blur\b/);
      expect(surface).not.toMatch(/\bbg-[^\s]+\//);
    }
  });
});

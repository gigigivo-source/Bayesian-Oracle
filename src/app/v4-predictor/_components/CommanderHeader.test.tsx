// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommanderHeader } from "./CommanderHeader";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

async function render(deadlinePassed: boolean) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <CommanderHeader
        week={19}
        reviewsOutstanding={0}
        total={200}
        deadlineIso="2027-01-01T19:00:00.000Z"
        deadlinePassed={deadlinePassed}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-01T15:26:00.000Z"));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("CommanderHeader snapshot deadline", () => {
  it("uses the supplied snapshot cutoff instead of the static competition deadline", async () => {
    const container = await render(false);
    expect(container.textContent).toContain("Locks in 03:34:00");
    expect(container.textContent).not.toContain("Deadline passed");
  });

  it("honors the server lock state even before the client countdown ticks", async () => {
    const container = await render(true);
    expect(container.textContent).toContain("Deadline passed");
  });
});

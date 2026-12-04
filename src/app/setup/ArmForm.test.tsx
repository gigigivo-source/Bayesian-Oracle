// @vitest-environment happy-dom

// The form is the only UI that mints a credential. Two things must hold:
// the key is never left in component state after a successful arm, and a
// rejected key surfaces a reason instead of failing silently.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const armActionMock = vi.fn();
vi.mock("@/app/actions/auth", () => ({
  armAction: (...args: unknown[]) => armActionMock(...args),
}));

import { ArmForm } from "./ArmForm";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  armActionMock.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(): Promise<void> {
  await act(async () => {
    root.render(<ArmForm />);
  });
}

function input(): HTMLInputElement {
  return host.querySelector<HTMLInputElement>("#setup-key")!;
}

function button(): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
}

function setValue(value: string): void {
  const el = input();
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit(): Promise<void> {
  await act(async () => {
    button().closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe("ArmForm", () => {
  it("submits nothing when the field is empty", async () => {
    await render();
    await submit();
    expect(armActionMock).not.toHaveBeenCalled();
  });

  it("disables the button until something is typed", async () => {
    await render();
    expect(button().disabled).toBe(true);
    setValue("app-secret");
    expect(button().disabled).toBe(false);
  });

  it("passes the trimmed key to the action", async () => {
    armActionMock.mockResolvedValue({ ok: true });
    await render();
    setValue("  app-secret  ");
    await submit();
    expect(armActionMock).toHaveBeenCalledWith("app-secret");
  });

  it("shows the unlocked state and clears the field on success", async () => {
    armActionMock.mockResolvedValue({ ok: true });
    await render();
    setValue("app-secret");
    await submit();
    expect(host.textContent).toContain("This device is unlocked");
    expect(input()).toBeNull();
  });

  it("surfaces a rejected key", async () => {
    armActionMock.mockResolvedValue({ ok: false, reason: "wrong-key", error: "Setup key rejected." });
    await render();
    setValue("nope");
    await submit();
    expect(host.textContent).toContain("Setup key rejected.");
    expect(input()).not.toBeNull();
  });

  it("stays quiet on the expected `disabled` answer (no key configured)", async () => {
    armActionMock.mockResolvedValue({ ok: false, reason: "disabled" });
    await render();
    setValue("anything");
    await submit();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("surfaces an unconfigured server", async () => {
    armActionMock.mockResolvedValue({
      ok: false,
      reason: "unconfigured",
      error: "APP_SECRET is not set on the server, so there is nothing to arm.",
    });
    await render();
    setValue("anything");
    await submit();
    expect(host.textContent).toContain("APP_SECRET is not set");
  });
});

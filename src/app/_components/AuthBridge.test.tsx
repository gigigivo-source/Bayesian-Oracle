// @vitest-environment happy-dom

// The bridge is the only thing standing between "APP_SECRET is set" and "every
// write button in the UI 401s with no explanation". It must send an unarmed
// device to /setup, and must stay completely out of the way otherwise.
//
// The dangerous failure is over-eagerness: if it redirected on every load, an
// already-armed device would bounce to /setup forever. Each negative case here
// is a loop.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bootstrapAuthMock = vi.fn();
vi.mock("@/app/actions/auth", () => ({
  bootstrapAuthAction: () => bootstrapAuthMock(),
}));

import { AuthBridge } from "./AuthBridge";

let host: HTMLDivElement;
let root: Root;

const assignMock = vi.fn();

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  assignMock.mockReset();
  bootstrapAuthMock.mockReset();

  // happy-dom's location is read-only; replace just the two members we use.
  Object.defineProperty(globalThis, "location", {
    value: { pathname: "/", assign: assignMock },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function mount(): Promise<void> {
  await act(async () => {
    root.render(<AuthBridge />);
  });
  // Let the async status probe resolve.
  await act(async () => {
    await Promise.resolve();
  });
}

describe("AuthBridge", () => {
  it("sends an unarmed device to /setup when writes are protected", async () => {
    bootstrapAuthMock.mockResolvedValue({ armed: false, protected: true });
    await mount();
    expect(bootstrapAuthMock).toHaveBeenCalledTimes(1);
    expect(assignMock).toHaveBeenCalledWith("/setup");
  });

  it("does nothing when the device is already armed", async () => {
    bootstrapAuthMock.mockResolvedValue({ armed: true, protected: true });
    await mount();
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("does nothing when no APP_SECRET is configured (nothing to arm)", async () => {
    bootstrapAuthMock.mockResolvedValue({ armed: false, protected: false });
    await mount();
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("does not bounce someone who is already on /setup", async () => {
    (globalThis.location as unknown as { pathname: string }).pathname = "/setup";
    bootstrapAuthMock.mockResolvedValue({ armed: false, protected: true });
    await mount();
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("swallows a failed probe instead of taking the hub down", async () => {
    bootstrapAuthMock.mockRejectedValue(new Error("network"));
    await expect(mount()).resolves.toBeUndefined();
    expect(assignMock).not.toHaveBeenCalled();
  });

  it("renders nothing", async () => {
    bootstrapAuthMock.mockResolvedValue({ armed: true, protected: true });
    await mount();
    expect(host.innerHTML).toBe("");
  });
});

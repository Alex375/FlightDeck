import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const handOver = vi.fn();

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: async () => ({
    version: "9.9.9",
    currentVersion: "1.0.0",
    downloadAndInstall: async () => void calls.push("install"),
    close: async () => {},
  }),
}));
vi.mock("@tauri-apps/plugin-process", () => ({
  relaunch: async () => void calls.push("relaunch"),
}));
vi.mock("../ipc/client", () => ({
  commands: {
    handOverKeychainKey: () => {
      calls.push("hand over");
      return handOver();
    },
  },
}));

import { useUpdater } from "./updater";

async function installUpdate() {
  await useUpdater.getState().check();
  await useUpdater.getState().install();
}

// macOS ties a keychain item to one build: the installed version must receive the key before
// it starts, or its first launch asks for the keychain password.
describe("install", () => {
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    vi.spyOn(console, "error").mockImplementation(() => {});
    useUpdater.setState({ status: "idle", update: null, error: null });
  });

  it("hands the keychain key to the installed version, then relaunches", async () => {
    handOver.mockResolvedValue({ status: "ok", data: null });
    await installUpdate();
    expect(calls).toEqual(["install", "hand over", "relaunch"]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("relaunches anyway when the hand-over fails, and logs why", async () => {
    handOver.mockResolvedValueOnce({ status: "error", error: "no" });
    await installUpdate();
    useUpdater.setState({ status: "idle" });
    handOver.mockRejectedValueOnce(new Error("gone"));
    await installUpdate();
    expect(calls.filter((c) => c === "relaunch")).toHaveLength(2);
    expect(console.error).toHaveBeenCalledTimes(2);
  });
});

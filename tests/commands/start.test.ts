import { homedir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ensureBrowserMemoryLimit,
  parseMemoryToMiB,
  resolveHostMounts,
} from "../../src/commands/start.js";

describe("browser memory limits", () => {
  it("parses Docker-style memory values into MiB", () => {
    expect(parseMemoryToMiB("512m")).toBe(512);
    expect(parseMemoryToMiB("2g")).toBe(2048);
    expect(parseMemoryToMiB("1.5gb")).toBe(1536);
    expect(parseMemoryToMiB("1048576")).toBe(1);
    expect(parseMemoryToMiB("bad-value")).toBeNull();
  });

  it("raises browser runs to at least 2g without lowering larger limits", () => {
    expect(ensureBrowserMemoryLimit("512m")).toEqual({
      memoryLimit: "2g",
      bumped: true,
    });
    expect(ensureBrowserMemoryLimit("2g")).toEqual({
      memoryLimit: "2g",
      bumped: false,
    });
    expect(ensureBrowserMemoryLimit("3g")).toEqual({
      memoryLimit: "3g",
      bumped: false,
    });
  });
});

describe("resolveHostMounts", () => {
  const saved = { source: "~/.", target: "/host/data", mode: "ro" } as const;

  it("expands saved paths without rewriting config and appends CLI mounts in order", async () => {
    const inspect = vi.fn(async () => false);
    const absolute = { source: process.cwd(), target: "/host/project", mode: "rw" } as const;
    const mounts = await resolveHostMounts(
      { mount: ["tests:/host/tests:ro"] }, [saved, absolute], inspect,
    );
    expect(mounts).toEqual([
      { ...saved, source: homedir() },
      absolute,
      { source: resolve("tests"), target: "/host/tests", mode: "ro" },
    ]);
    expect(saved.source).toBe("~/.");
    expect(inspect).not.toHaveBeenCalled();
  });

  it("keeps an existing named volume with a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const volume = { ...saved, source: "data" };
      const mounts = await resolveHostMounts({}, [volume], async (name) => name === "data");
      expect(mounts).toEqual([volume]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"data" is a Docker named volume'));
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["tests", "./tests"])("refuses a saved relative path %s even if it exists locally", async (source) => {
    const inspect = vi.fn(async () => false);
    await expect(resolveHostMounts({}, [{ ...saved, source }], inspect)).rejects.toThrow(/absolute path/);
    expect(inspect).toHaveBeenCalledTimes(source === "tests" ? 1 : 0);
  });
});

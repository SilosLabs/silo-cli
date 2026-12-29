import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execa } from "execa";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Runs the real CLI entry point (via tsx) with a throwaway HOME, so the exit
// code is exactly what a shell script would see. cli.ts parses argv on import,
// so it can't be exercised in-process.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
let home: string;

// conf stores the config under $XDG_CONFIG_HOME on Linux when it's set (CI
// runners set it), ignoring HOME. Pin it inside each throwaway HOME, or every
// test shares, and writes to, the runner's real config directory.
function isolatedEnv(homeDir: string): Record<string, string> {
  return { HOME: homeDir, XDG_CONFIG_HOME: join(homeDir, ".config") };
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "silo-cli-test-"));
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

function silo(...args: string[]) {
  return execa("node", ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: repoRoot,
    env: isolatedEnv(home),
    reject: false,
  });
}

describe("CLI exit codes", () => {
  it.each(["bogus-cmd", "--bogus"])(
    "exits 1 for an unknown command or option (%s)",
    async (arg) => {
      const result = await silo(arg);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/unknown (command|option)/);
    },
    30_000,
  );

  it.each(["--help", "--version"])(
    "exits 0 for %s",
    async (arg) => {
      const result = await silo(arg);
      expect(result.exitCode).toBe(0);
    },
    30_000,
  );
});

// ---------------------------------------------------------------------------
// Commands that fail must exit non-zero, so scripts and CI can rely on them.
// A fake `docker` on PATH stands in for the daemon. FAKE_DOCKER_FAIL picks what
// fails: "all", "rmi", "rm:<container>", "build", or "build:<image>".
// ---------------------------------------------------------------------------

const FAKE_DOCKER = `#!/bin/sh
[ "$FAKE_DOCKER_FAIL" = "all" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
case "$1" in
  info|version|stop) exit 0 ;;
  build)
    [ "$FAKE_DOCKER_FAIL" = "build" ] && exit 1
    for a in "$@"; do [ "build:$a" = "$FAKE_DOCKER_FAIL" ] && exit 1; done
    exit 0 ;;
  ps) printf 'silo-a\\nsilo-b\\n'; exit 0 ;;
  rm) for a in "$@"; do [ "rm:$a" = "$FAKE_DOCKER_FAIL" ] && { echo "Error: could not remove $a" >&2; exit 1; }; done; exit 0 ;;
  rmi) [ "$FAKE_DOCKER_FAIL" = "rmi" ] && { echo "Error: No such image" >&2; exit 1; }; exit 0 ;;
  volume) [ "$2" = "inspect" ] && [ -n "$FAKE_DOCKER_VOLUME" ] && [ "$3" = "$FAKE_DOCKER_VOLUME" ] && exit 0; exit 1 ;;
  *) exit 1 ;;
esac
`;

describe("exit codes when a command fails", () => {
  let fakeBin: string;
  let configuredHome: string;
  let legacyHome: string;
  let bareNameHome: string;
  let missingWorkspaceHome: string;

  beforeAll(async () => {
    fakeBin = mkdtempSync(join(tmpdir(), "silo-fake-docker-"));
    writeFileSync(join(fakeBin, "docker"), FAKE_DOCKER);
    chmodSync(join(fakeBin, "docker"), 0o755);

    configuredHome = await homeWithConfig((h) => join(h, "ws"));
    // A config saved before workspace paths were expanded: "~/ws" verbatim.
    legacyHome = await homeWithConfig(() => "~/ws");
    // Older configs could hold a bare name, which Docker mounted as a named volume.
    bareNameHome = await homeWithConfig(() => "ws");
    missingWorkspaceHome = await homeWithConfig((h) => join(h, "deleted-workspace"));
  }, 30_000);

  afterAll(() => {
    rmSync(fakeBin, { recursive: true, force: true });
    rmSync(configuredHome, { recursive: true, force: true });
    rmSync(legacyHome, { recursive: true, force: true });
    rmSync(bareNameHome, { recursive: true, force: true });
    rmSync(missingWorkspaceHome, { recursive: true, force: true });
  });

  /** A temp HOME holding a real, valid config written through the config manager. */
  async function homeWithConfig(
    workspace: (homeDir: string) => string,
    mountSource?: string,
  ): Promise<string> {
    const homeDir = mkdtempSync(join(tmpdir(), "silo-cli-home-"));
    mkdirSync(join(homeDir, "ws"));
    const write = `
      const { writeConfig } = await import("./src/config/manager.ts");
      const { SiloConfigSchema } = await import("./src/config/schema.ts");
      writeConfig(SiloConfigSchema.parse({
        version: "1",
        llm: { provider: "openai", apiKey: "sk-test-key", model: "gpt-4o" },
        sandbox: { image: "silo-sandbox:latest", containerName: "silo-agent",
          hostMounts: ${JSON.stringify(mountSource ? [{ source: mountSource, target: "/host/data", mode: "ro" }] : [])},
          workspacePath: ${JSON.stringify(workspace(homeDir))}, cpuLimit: "1.0", memoryLimit: "1g", autoOpenLogs: false },
      }));`;
    await execa("node", ["--import", "tsx", "--input-type=module", "-e", write], {
      cwd: repoRoot,
      env: isolatedEnv(homeDir),
    });
    return homeDir;
  }

  function siloWith(homeDir: string, fail: string, ...args: string[]) {
    return siloEnv(homeDir, { FAKE_DOCKER_FAIL: fail }, ...args);
  }

  function siloEnv(homeDir: string, fakeEnv: Record<string, string>, ...args: string[]) {
    return execa("node", ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: repoRoot,
      env: { ...isolatedEnv(homeDir), PATH: `${fakeBin}:${process.env.PATH}`, ...fakeEnv },
      reject: false,
    });
  }

  it("build --all-frameworks finishes the batch but exits 1 if one image fails", async () => {
    const result = await siloWith(home, "build:silo-sandbox-crewai:latest", "build", "--all-frameworks");
    const output = result.stdout + result.stderr;
    expect(output).toContain("silo-sandbox-langgraph:latest");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Failed frameworks: crewai");
  }, 30_000);

  it("build --all-frameworks --browser exits 1 if every build fails", async () => {
    const result = await siloWith(home, "build", "build", "--all-frameworks", "--browser");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Built 0\/\d+ framework images/);
  }, 30_000);

  it("build --all-frameworks exits 0 if every build succeeds", async () => {
    const result = await siloWith(home, "", "build", "--all-frameworks");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Built ([1-9]\d*)\/\1 framework images/);
  }, 30_000);

  it("doctor exits 1 when a check fails", async () => {
    const result = await siloWith(home, "all", "doctor");
    expect(result.stdout + result.stderr).toMatch(/critical issue/);
    expect(result.exitCode).toBe(1);
  }, 30_000);

  it("snapshot delete exits 1 when the snapshot can't be deleted", async () => {
    const result = await siloWith(configuredHome, "rmi", "snapshot", "delete", "missing");
    expect(result.exitCode).toBe(1);
  }, 30_000);

  it("stop --all exits 1 when a container can't be stopped", async () => {
    const result = await siloWith(configuredHome, "rm:silo-b", "stop", "--all");
    expect(result.stdout + result.stderr).toMatch(/Could not stop: silo-b/);
    expect(result.exitCode).toBe(1);
  }, 30_000);

  it("stop --all still exits 0 when everything stops", async () => {
    const result = await siloWith(configuredHome, "", "stop", "--all");
    expect(result.stdout + result.stderr).toMatch(/shut down cleanly/);
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it("snapshot delete still exits 0 when the snapshot is deleted", async () => {
    const result = await siloWith(configuredHome, "", "snapshot", "delete", "present");
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it("doctor checks the expanded workspace path from an older ~/ config", async () => {
    const result = await siloWith(legacyHome, "", "doctor");
    const out = result.stdout + result.stderr;
    expect(out).toContain(`Workspace: ${join(legacyHome, "ws")}`);
    expect(out).not.toMatch(/Directory does not exist/);
  }, 30_000);

  it("doctor recognises an older bare-name workspace as an existing Docker volume", async () => {
    const result = await siloEnv(bareNameHome, { FAKE_DOCKER_VOLUME: "ws" }, "doctor");
    expect(result.stdout + result.stderr).toMatch(/Workspace "ws" is a Docker named volume/);
  }, 30_000);

  it("start refuses a missing saved host mount before checking the workspace", async () => {
    // A missing workspace also stops start before any daemon work on older versions.
    const dir = await homeWithConfig((h) => join(h, "missing-ws"), "~/missing-data");
    try {
      const result = await siloEnv(dir, {}, "start");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`Host mount source does not exist: ${join(dir, "missing-data")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("start refuses a bare-name workspace with no such volume instead of mounting a folder", async () => {
    const result = await siloEnv(bareNameHome, {}, "start");
    expect(result.stdout + result.stderr).toMatch(/"ws", is relative/);
    expect(result.exitCode).toBe(1);
  }, 30_000);

  it("start refuses a workspace folder that doesn't exist", async () => {
    const result = await siloEnv(missingWorkspaceHome, {}, "start");
    expect(result.stdout + result.stderr).toMatch(/Workspace folder does not exist/);
    expect(result.exitCode).toBe(1);
  }, 30_000);
});

describe("filtered audit tails", () => {
  function writeAudit(entries: object[]) {
    const dir = join(home, ".silo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "audit.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }

  it.each([
    ["logs", "0"],
    ["traces", "-1"],
    ["logs", "abc"],
    ["traces", "1.5"],
    ["logs", "2junk"],
    ["traces", "9007199254740992"],
  ])("rejects %s --tail %s without printing audit data", async (command, count) => {
    writeAudit([{ category: "trace", traceEvent: "step" }]);
    const result = await silo(command, "--tail", count, "--json");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/--tail.*positive integer/);
    expect(result.stdout).toBe("");
  }, 30_000);

  it("exports the entire active audit file without including rotated files", async () => {
    const records = Array.from({ length: 25 }, (_, i) => ({ category: "llm", messageIndex: i }));
    writeAudit(records);
    writeFileSync(join(home, ".silo", "audit.1.jsonl"), '{"category":"older"}\n');

    const result = await silo("logs", "--all", "--json");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n").map((line) => JSON.parse(line))).toEqual(records);
  }, 30_000);

  it("exports all matching records in order while plain --json still tails 20", async () => {
    const matches = Array.from({ length: 25 }, (_, i) => ({ category: "egress", host: `host-${i}` }));
    writeAudit([...matches, { category: "llm" }]);
    const args = ["logs", "--json", "--category", "egress"];

    const recent = await silo(...args);
    expect(recent.exitCode).toBe(0);
    expect(recent.stdout.split("\n").map((line) => JSON.parse(line))).toEqual(matches.slice(-20));

    const all = await silo(...args, "--all");
    expect(all.exitCode).toBe(0);
    expect(all.stdout.split("\n").map((line) => JSON.parse(line))).toEqual(matches);
  }, 30_000);

  it.each([["--tail", "2"], ["--follow"]])("rejects logs --all with %s", async (...args) => {
    const result = await silo("logs", "--all", "--json", ...args);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("cannot be used with");
    expect(result.stdout).toBe("");
  }, 30_000);

  it("finds a trace even when the newest audit entries are all unrelated", async () => {
    const trace = { category: "trace", traceEvent: "agent_start" };
    writeAudit([trace, ...Array(10).fill({ category: "llm_message" })]);

    const result = await silo("traces", "--tail", "1", "--json");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(JSON.stringify(trace));
  }, 30_000);

  it("tails matching tool calls in order across both event formats", async () => {
    const framework = { category: "trace", traceEvent: "tool_call", toolName: "search" };
    const provider = { category: "tool_call", toolName: "read" };
    writeAudit([
      { category: "tool_call", toolName: "older" },
      framework,
      provider,
      ...Array(10).fill({ category: "trace", traceEvent: "step" }),
    ]);

    const result = await silo("traces", "--event", "tool_call", "--tail", "2", "--json");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n").map((line) => JSON.parse(line))).toEqual([framework, provider]);
  }, 30_000);

  it("keeps matching logs in order when fewer than the requested count exist", async () => {
    const first = { category: "egress", host: "first.example" };
    const last = { category: "egress", host: "last.example" };
    writeAudit([first, { category: "llm" }, last]);

    const result = await silo("logs", "--category", "egress", "--tail", "5", "--json");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.split("\n").map((line) => JSON.parse(line))).toEqual([first, last]);
  }, 30_000);
});

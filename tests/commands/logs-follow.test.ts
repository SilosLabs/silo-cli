import { spawn } from "node:child_process";
import { execa } from "execa";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const line = (host: string, category = "egress") => JSON.stringify({ category, host }) + "\n";

describe("logs --follow --json", () => {
  let home: string;
  let file: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "silo-follow-"));
    file = join(home, ".silo", "audit.jsonl");
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("keeps one-shot JSON output empty when there are no matches", async () => {
    const result = await execa(process.execPath, ["--import", "tsx", "src/cli.ts", "logs", "--json"], {
      env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
    });
    expect(result.stdout).toBe("");
  }, 30_000);

  async function follow(check: (output: () => string) => Promise<void>) {
    const child = spawn(process.execPath, [
      "--import", "tsx", "src/cli.ts", "logs", "--follow", "--json", "--tail", "1", "--category", "egress",
    ], { env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config") } });
    const closed = once(child, "close");
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    try {
      await vi.waitFor(() => {
        if (child.exitCode !== null || stderr.includes("Following")) return;
        throw new Error("Waiting for the initial log read");
      }, { timeout: 10_000 });
      expect(child.exitCode, stdout + stderr).toBeNull();
      await check(() => stdout);
      const beforeStop = stdout;
      child.kill("SIGINT");
      await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 5000 });
      expect(await closed).toEqual([0, null]);
      expect(stdout).toBe(beforeStop);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await closed;
    }
  }

  it("tails the initial matches, then streams every new match once across rotation", async () => {
    mkdirSync(join(home, ".silo"));
    writeFileSync(file, line("older") + line("initial") + line("ignored", "llm"));
    await follow(async (output) => {
      await vi.waitFor(() => expect(output()).toBe(line("initial")));
      appendFileSync(file, line("skip", "llm") + line("first") + line("second"));
      const expected = line("initial") + line("first") + line("second");
      await vi.waitFor(() => expect(output()).toBe(expected), { timeout: 5000 });
      appendFileSync(file, line("before-rotation"));
      renameSync(file, file + ".old");
      writeFileSync(file, line("after-rotation"));
      const rotated = expected + line("before-rotation") + line("after-rotation");
      await vi.waitFor(() => expect(output()).toBe(rotated), { timeout: 5000 });
    });
  }, 30_000);

  it("finishes a partial initial record without corrupting split UTF-8", async () => {
    mkdirSync(join(home, ".silo"));
    const record = Buffer.from(line("café"));
    const split = record.indexOf("é") + 1;
    writeFileSync(file, record.subarray(0, split));
    await follow(async (output) => {
      appendFileSync(file, record.subarray(split));
      await vi.waitFor(() => expect(output()).toBe(line("café")), { timeout: 5000 });
    });
  }, 30_000);

  it("waits for the first matching entry even if the log does not exist yet", async () => {
    await follow(async (output) => {
      mkdirSync(join(home, ".silo"), { recursive: true });
      writeFileSync(file, line("ignored", "llm") + line("new"));
      await vi.waitFor(() => expect(output()).toBe(line("new")), { timeout: 5000 });
    });
  }, 30_000);
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";

const workspace = `kind: Workspace
name: review
files:
  - path: docs/AGENTS.md
    content: |
      Run tests before finishing.
`;
const manifest = workspace + `---
kind: Agent
name: editor
workspace: review
framework: crewai
browser: true
resources: {cpus: 1.5, memory: 1g}
`;

describe("silo apply", () => {
  let home: string;
  let root: string;
  let env: Record<string, string>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "silo-apply-"));
    root = join(home, ".silo", "workspaces");
    env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: `${home}:${process.env.PATH}` };
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function apply(input: string, ...flags: string[]) {
    return execa(process.execPath, ["--import", "tsx", "src/cli.ts", "apply", "-f", "-", ...flags],
      { input, env, reject: false });
  }

  it("previews a file without Git, onboarding, Docker or workspace writes", async () => {
    const file = join(home, "silo.yaml");
    writeFileSync(file, manifest.replace("files:", "git: [{repo: https://example.org/team/project.git}]\nfiles:"));
    const { stdout } = await execa(process.execPath, ["--import", "tsx", "src/cli.ts", "apply", "-f", file, "--dry-run"], { env });
    expect(stdout).toContain("Agent editor");
    expect(stdout).toContain("project.git");
    expect(stdout).toContain("memory: 2g");
    expect(stdout).not.toContain("Run tests before finishing");
    expect(existsSync(root)).toBe(false);
  });

  it("validates later documents before creating the first workspace", async () => {
    const result = await apply(manifest + "unknown: true\n");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Document 2.*unknown/);
    expect(existsSync(root)).toBe(false);
  });

  it("preserves edits on reapply and refuses changed definitions", async () => {
    const file = join(root, "review", "workspace", "docs", "AGENTS.md");
    expect((await apply(manifest, "--prepare-only")).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("Run tests before finishing.\n");
    writeFileSync(file, "edited");
    expect((await apply(workspace)).stdout).toContain("Reuse workspace");
    const changed = await apply(workspace.replace("Run tests", "Build"));
    expect(changed.exitCode).toBe(1);
    expect(changed.stderr).toContain("different definition");
    expect(readFileSync(file, "utf8")).toBe("edited");
  }, 30_000);

  it("checks every existing workspace before preparing any new ones", async () => {
    expect((await apply(workspace)).exitCode).toBe(0);
    const result = await apply(`kind: Workspace\nname: second\n---\n${workspace.replace("Run tests", "Build")}`);
    expect(result.exitCode).toBe(1);
    expect(existsSync(join(root, "second"))).toBe(false);
  }, 30_000);

  it("refuses an unmanaged directory and a symlink in place of a workspace", async () => {
    mkdirSync(join(root, "review"), { recursive: true });
    symlinkSync(home, join(root, "alias"));
    expect((await apply(workspace)).stderr).toMatch(/unmanaged/);
    expect((await apply(workspace.replace("review", "alias"))).stderr).toMatch(/link/);
    expect(existsSync(join(home, "workspace"))).toBe(false);
  });

  it("leaves no published workspace or staging directory after a failed fetch", async () => {
    writeFileSync(join(home, "git"), '#!/bin/sh\n[ "$1" != fetch ]\n', { mode: 0o755 });
    const result = await apply(workspace + "git: [{repo: https://example.org/project.git}]\n");
    expect(result.exitCode).toBe(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it("checks out a branch and a pinned revision once using real Git and an offline fixture", async () => {
    const repo = join(home, "fixture");
    const git = (args: string[]) => execa("git", args, { env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    await git(["init", "-q", "-b", "feature", repo]);
    writeFileSync(join(repo, "README"), "first");
    await git(["-C", repo, "add", "README"]);
    await git(["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture"]);
    const { stdout: sha } = await git(["-C", repo, "rev-parse", "HEAD"]);
    // Substitute only the remote transport. No external host is contacted.
    const { stdout: executable } = await execa("which", ["git"]);
    writeFileSync(join(home, "git"), `#!/bin/sh
[ "$GIT_ALLOW_PROTOCOL" = https ] && [ "$GIT_TERMINAL_PROMPT" = 0 ] || exit 1
export GIT_ALLOW_PROTOCOL=file
exec "${executable}" -c "url.file://${repo}.insteadOf=https://example.org/project.git" "$@"
`, { mode: 0o755 });
    const input = workspace + `git:
  - repo: https://example.org/project.git
    branch: feature
  - repo: https://example.org/project.git
    target: pinned
    ref: "${sha}"
`;
    const result = await apply(input);
    expect(result.exitCode, result.stderr).toBe(0);
    for (const dir of ["project", "pinned"]) {
      expect(readFileSync(join(root, "review", "workspace", dir, "README"), "utf8")).toBe("first");
    }
    expect(JSON.parse(readFileSync(join(root, "review", "prepared.json"), "utf8")).revisions)
      .toEqual([{ target: "project", revision: sha }, { target: "pinned", revision: sha }]);
    writeFileSync(join(home, "git"), "#!/bin/sh\nexit 1\n");
    expect((await apply(input)).exitCode).toBe(0);
  }, 30_000);

  it("starts named agents with isolated settings, reuses a matching run and rejects conflicts", async () => {
    mkdirSync(join(home, ".silo"), { recursive: true });
    // The CLI sees a live proxy, so the test never starts a detached daemon.
    writeFileSync(join(home, ".silo", "proxy.pid"), String(process.pid));
    await execa(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { writeConfig } from "./src/config/manager.ts";
      import { SiloConfigSchema } from "./src/config/schema.ts";
      writeConfig(SiloConfigSchema.parse({
        llm: { provider: "openai", apiKey: "test-key", model: "test" },
        sandbox: { workspacePath: "/default", hostMounts: [{source: "/private-data", target: "/host/data"}] }
      }));
    `], { env });
    writeFileSync(join(home, "docker"), `#!/bin/sh
case "$1" in
  info|image) exit 0 ;;
  network) echo true ;;
  inspect)
    case "$*" in *silo-gateway*) echo 'true 8199|llm.gateway'; exit 0 ;; esac
    [ -f "$HOME/label" ] || exit 1
    if [ -f "$HOME/stopped" ]; then echo false; exit 0; fi
    if [ "$3" = "{{json .}}" ]; then
      printf '{"Config":{"Labels":{"silo.apply":"%s"}}}' "$(cat "$HOME/label")"
    else
      echo true
    fi ;;
  run)
    printf '%s\\n' "$@" >> "$HOME/args"
    for arg in "$@"; do
      case "$arg" in silo.apply=*) echo "$arg" | cut -d= -f2 > "$HOME/label" ;; esac
    done
    echo test-container ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

    const result = await apply(manifest);
    expect(result.exitCode, result.stderr).toBe(0);
    const args = readFileSync(join(home, "args"), "utf8");
    expect(args).toContain("--name\nsilo-editor\n");
    expect(args).toContain(`${join(root, "review", "workspace")}:/workspace:rw`);
    expect(args).toContain("--cpus\n1.5\n--memory\n2g");
    expect(args).toContain("silo-sandbox-crewai-browser:latest");
    expect(args).toContain("--cap-drop\nALL");
    expect(args).not.toContain("/private-data");
    expect(args).not.toContain("test-key");
    expect(existsSync(join(home, ".silo", "policy.yaml"))).toBe(false);
    const again = await apply(manifest);
    expect(again.exitCode, again.stderr).toBe(0);
    expect(again.stdout).toContain("already running");
    const conflict = await apply(manifest.replace("cpus: 1.5", "cpus: 2"));
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toContain("different definition");
    writeFileSync(join(home, "stopped"), "");
    const stopped = await apply(manifest);
    expect(stopped.exitCode).toBe(1);
    expect(stopped.stderr).toContain("already exists");
    expect(readFileSync(join(home, "args"), "utf8")).toBe(args);
  }, 30_000);
});

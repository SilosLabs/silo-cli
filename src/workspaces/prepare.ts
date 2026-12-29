import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execa } from "execa";
import type { Workspace } from "./manifest.js";

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory()) throw new Error(`Expected a directory, not a file or link: ${path}`);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export async function planWorkspace(spec: Workspace, root = join(homedir(), ".silo", "workspaces")) {
  const dir = join(root, spec.name);
  const path = join(dir, "workspace");
  const id = fingerprint(spec);
  const reuse = await isDirectory(root) && await isDirectory(dir);
  if (reuse) {
    // The marker is a sibling of the bind mount, outside the agent's writable tree.
    const marker = join(dir, "prepared.json");
    const stat = await lstat(marker).catch(() => null);
    if (!stat?.isFile() || !(await isDirectory(path))) {
      throw new Error(`Refusing to replace incomplete or unmanaged workspace: ${dir}`);
    }
    const saved = JSON.parse(await readFile(marker, "utf8"));
    if (saved?.id !== id) {
      throw new Error(`Workspace "${spec.name}" has a different definition. Use a new name to preserve existing work.`);
    }
  }
  return { spec, dir, path, id, reuse };
}

type Plan = Awaited<ReturnType<typeof planWorkspace>>;

// Bootstrap only public HTTPS repositories. Do not inherit host credentials,
// Git URL rewrites, templates, hooks, filters or interactive credential prompts.
async function checkout(item: Workspace["git"][number], cwd: string, home: string) {
  await mkdir(cwd, { recursive: true });
  const git = (...args: string[]) => execa("git", args, {
    cwd, extendEnv: false, stdin: "ignore", timeout: 120_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
    },
  });
  await git("init", "--quiet", "--template=");
  await git("remote", "add", "origin", item.repo);
  const ref = item.branch ? `refs/heads/${item.branch}` : item.ref ?? "HEAD";
  await git("fetch", "--quiet", "--depth=1", "--no-tags", "origin", ref);
  const revision = (await git("rev-parse", "FETCH_HEAD")).stdout;
  if (item.ref && revision !== item.ref.toLowerCase()) throw new Error(`Unexpected revision for ${item.target}`);
  await git("checkout", "--quiet", ...(item.branch ? ["-B", item.branch] : ["--detach"]), revision);
  return { target: item.target, revision };
}

export async function prepareWorkspace(plan: Plan): Promise<void> {
  if (plan.reuse) return;
  const root = dirname(plan.dir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(root, ".prepare-"));
  try {
    const workspace = join(staging, "workspace");
    await mkdir(workspace);
    const revisions = [];
    for (const item of plan.spec.git) {
      revisions.push(await checkout(item, join(workspace, item.target), staging));
    }
    for (const file of plan.spec.files) {
      const path = join(workspace, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content, { flag: "wx" });
    }
    await writeFile(join(staging, "prepared.json"), JSON.stringify({ id: plan.id, revisions }) + "\n");
    // Publish only after all writes succeed. A concurrent preparation cannot
    // replace a populated directory.
    await rename(staging, plan.dir);
  } catch (err) {
    await rm(staging, { recursive: true, force: true });
    throw err;
  }
}

import { readFile } from "node:fs/promises";
import { readConfig } from "../config/manager.js";
import { getFramework } from "../frameworks/registry.js";
import { log } from "../utils/logger.js";
import { assertDockerAvailable } from "../utils/system.js";
import { parseManifest } from "../workspaces/manifest.js";
import { fingerprint, planWorkspace, prepareWorkspace } from "../workspaces/prepare.js";
import { ensureBrowserMemoryLimit, runStart } from "./start.js";

interface ApplyOptions {
  file: string;
  dryRun?: boolean;
  prepareOnly?: boolean;
}

async function readSource(file: string): Promise<string> {
  if (file !== "-") return readFile(file, "utf8");
  let source = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) source += chunk;
  return source;
}

export async function runApply(opts: ApplyOptions): Promise<void> {
  const { workspaces, agents } = parseManifest(await readSource(opts.file));
  // Validate every document, reference and existing marker before the first write.
  const plans = await Promise.all(workspaces.map((spec) => planWorkspace(spec)));
  const byName = new Map(plans.map((plan) => [plan.spec.name, plan]));

  for (const { spec, path, reuse } of plans) {
    log.info(`${reuse ? "Reuse" : "Prepare"} workspace ${spec.name} → ${path}`);
    for (const git of spec.git) {
      log.info(`  Git: ${git.repo} @ ${git.ref ?? git.branch ?? "HEAD"} → ${git.target}`);
    }
    for (const file of spec.files) log.info(`  File: ${file.path}`);
  }
  for (const agent of agents) {
    const framework = agent.framework && getFramework(agent.framework);
    log.info(`Agent ${agent.name} → ${agent.workspace} (${agent.framework ?? "base"}${agent.browser ? " + browser" : ""})`);
    if (framework && framework.requiredPolicies.length) {
      log.info(`  Suggested presets (not applied): ${framework.requiredPolicies.join(", ")}`);
    }
    const { cpus, memory } = agent.resources;
    const limit = agent.browser && memory ? ensureBrowserMemoryLimit(memory).memoryLimit : memory;
    const fallback = agent.browser ? "default (at least 2g)" : "default";
    log.info(`  CPU: ${cpus ?? "default"}, memory: ${limit ?? fallback}`);
  }
  if (opts.dryRun) {
    log.info("Dry run complete. No workspace changes or agents started.");
    return;
  }

  if (agents.length && !opts.prepareOnly) {
    if (!readConfig()) throw new Error("Run `silo onboard` first or use --prepare-only.");
    await assertDockerAvailable();
  }
  for (const plan of plans) await prepareWorkspace(plan);
  if (opts.prepareOnly || !agents.length) {
    log.success("Workspaces ready.");
    return;
  }

  for (const agent of agents) {
    const plan = byName.get(agent.workspace)!;
    await runStart({
      name: agent.name,
      workspace: plan.path,
      framework: agent.framework,
      browser: agent.browser,
      rebuild: false,
      logs: false,
      manifest: { id: fingerprint([agent, plan.id, plan.path]), ...agent.resources },
    });
    log.info(`Connect with: silo connect --name ${agent.name}`);
  }
}

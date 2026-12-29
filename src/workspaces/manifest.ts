import { parseAllDocuments } from "yaml";
import { z } from "zod";
import "../frameworks/definitions.js";
import { isValidFramework } from "../frameworks/registry.js";

const name = z.string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use 1–63 lowercase letters, digits or hyphens")
  .refine((value) => !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(value), "Reserved resource name");

// Keep file and checkout destinations relative and portable across host platforms.
const destination = z.string().min(1).refine((value) => value.split("/").every((part) =>
  part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git" &&
  !/[\\:\x00-\x1f<>"|?*]|[. ]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
), "Expected a relative path without traversal, .git or reserved names");

const repo = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return value.startsWith("https://") && !/[\s\\?#@]/.test(value) &&
      !url.username && !url.password && url.pathname !== "/";
  } catch {
    return false;
  }
}, "Use an HTTPS Git URL without credentials, query or fragment");

const branch = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/, "Invalid Git branch")
  .refine((value) => !value.includes("..") &&
    value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")) &&
    !value.endsWith("."), "Invalid Git branch");

const checkout = z.object({
  repo,
  branch: branch.optional(),
  ref: z.string().regex(/^[a-f0-9]{40}$/i, "Use a full commit SHA").optional(),
  target: destination.optional(),
}).strict().refine((item) => !(item.branch && item.ref), "Choose branch or ref, not both")
  .transform((item, ctx) => {
    const basename = new URL(item.repo).pathname.replace(/\/$/, "").split("/").pop()!;
    const target = item.target ?? basename.replace(/\.git$/, "");
    if (!destination.safeParse(target).success) {
      ctx.addIssue({ code: "custom", fatal: true, path: ["target"], message: "Specify a valid checkout target" });
      return z.NEVER;
    }
    return { ...item, target };
  });

const workspace = z.object({
  kind: z.literal("Workspace"),
  name,
  git: z.array(checkout).default([]),
  files: z.array(z.object({ path: destination, content: z.string() }).strict()).default([]),
}).strict().superRefine((item, ctx) => {
  const paths = [...item.git.map((g) => g.target), ...item.files.map((f) => f.path)];
  const seen = new Set(paths.map((path) => path.normalize().toLowerCase()));
  // Never write inline files through a path supplied by a checkout.
  if (seen.size !== paths.length || [...seen].some((path) => {
    const parts = path.split("/");
    return parts.some((_, i) => i > 0 && seen.has(parts.slice(0, i).join("/")));
  })) ctx.addIssue({ code: "custom", message: "File and Git destinations must be distinct and cannot contain one another" });
});

const agent = z.object({
  kind: z.literal("Agent"),
  name: name.refine((id) => id !== "gateway", "Reserved agent name"),
  workspace: name,
  framework: name.refine(isValidFramework, "Unknown framework").optional(),
  browser: z.boolean().default(false),
  resources: z.object({
    cpus: z.number().finite().min(0.01).optional(),
    memory: z.string().regex(/^[1-9]\d*[mg]$/, "Use a Docker memory limit such as 512m or 2g").optional(),
  }).strict().default({}),
}).strict().refine((item) => !item.browser || item.framework, "Browser mode requires a framework");

export type Workspace = z.infer<typeof workspace>;
export type Agent = z.infer<typeof agent>;

export function parseManifest(source: string): { workspaces: Workspace[]; agents: Agent[] } {
  const workspaces = new Map<string, Workspace>();
  const agents = new Map<string, Agent>();
  for (const [index, doc] of parseAllDocuments(source, { prettyErrors: false }).entries()) {
    try {
      const problem = doc.errors[0] ?? doc.warnings[0];
      if (problem) throw problem;
      const raw = doc.toJS({ maxAliasCount: 0 });
      const schema = raw?.kind === "Workspace" ? workspace : raw?.kind === "Agent" ? agent : undefined;
      if (!schema) throw new Error("Expected kind: Workspace or kind: Agent");
      const result = schema.safeParse(raw);
      if (!result.success) {
        throw new Error(result.error.issues.map((e) => `${e.path.join(".") || raw.kind}: ${e.message}`).join("; "));
      }
      const item = result.data;
      if ((item.kind === "Workspace" ? workspaces : agents).has(item.name)) {
        throw new Error(`Duplicate ${item.kind} "${item.name}"`);
      }
      if (item.kind === "Workspace") workspaces.set(item.name, item);
      else agents.set(item.name, item);
    } catch (err) {
      throw new Error(`Document ${index + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!workspaces.size) throw new Error("Declare at least one Workspace");
  for (const item of agents.values()) {
    if (!workspaces.has(item.workspace)) {
      throw new Error(`Agent "${item.name}" references unknown workspace "${item.workspace}"`);
    }
  }
  return { workspaces: [...workspaces.values()], agents: [...agents.values()] };
}

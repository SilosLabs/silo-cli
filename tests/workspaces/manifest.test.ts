import { describe, expect, it } from "vitest";
import { parseManifest } from "../../src/workspaces/manifest.js";

const base = "kind: Workspace\nname: demo";
const agent = "kind: Agent\nname: worker\nworkspace: demo";
const url = "https://example.org/org/project.git";

describe("apply manifests", () => {
  it("resolves forward references and defaults a checkout target from its URL", () => {
    const plan = parseManifest(`${agent}
framework: crewai
browser: true
resources: {cpus: 1.5, memory: 2g}
---
${base}
git:
  - repo: ${url}
    branch: feature/work
files:
  - path: AGENTS.md
    content: |
      Run the tests.
`);
    expect(plan.agents[0]?.resources).toEqual({ cpus: 1.5, memory: "2g" });
    expect(plan.workspaces[0]?.git[0]?.target).toBe("project");
    expect(plan.workspaces[0]?.files[0]?.content).toBe("Run the tests.\n");
  });

  it.each([
    ["", /at least one/],
    [`${base}\n---\n${base}`, /Duplicate Workspace/],
    [`${base}\n---\n${agent}\n---\n${agent}`, /Duplicate Agent/],
    [`${base}\n---\n${agent.replace("demo", "missing")}`, /unknown workspace/],
    [`${base}\n---\n${agent}\nframework: nonexistent`, /Unknown framework/],
    [`${base}\n---\n${agent}\nbrowser: true`, /requires a framework/],
    [`${base}\n---\n${agent}\nresources: {cpus: 0}`, /resources.cpus/],
    [`${base}\n---\n${agent}\nresources: {disk: 1}`, /disk/],
    [`${base}\n---\n${agent}\nmounts: []`, /mounts/],
    [`${base}\nname: other`, /unique/],
    [`${base}\nfiles: [`, /Document 1/],
    [`${base}\ngit: [{repo: ${url}, branch: main, ref: "${"a".repeat(40)}"}]`, /branch or ref/],
    [`${base}\ngit: [{repo: ${url}, branch: --help}]`, /Invalid Git branch/],
    [`${base}\ngit: [{repo: https://example.org/.git}]`, /checkout target/],
    [`${base}\ngit: [{repo: ${url}}]\nfiles: [{path: PROJECT/a, content: text}]`, /distinct/],
    [`${base}\nfiles: [{path: a, content: x}, {path: a, content: y}]`, /distinct/],
  ] as const)("rejects invalid document %#", (yaml, expected) => {
    expect(() => parseManifest(yaml)).toThrow(expected);
  });

  it.each(["/tmp/file", "../file", "dir/../file", "C:/file", "dir\\file", ".git/config", "foo//bar"])(
    "refuses unsafe destinations: %s", (path) => {
      expect(() => parseManifest(`${base}\nfiles: [{path: '${path}', content: text}]`)).toThrow(/relative path/);
    },
  );

  it.each(["file:///repo", "git@example.org:repo", "https://user:secret@example.org/repo", "https://example.org/repo?token=x"])(
    "rejects non-HTTPS or credentialed URLs %#", (repo) => {
      expect(() => parseManifest(`${base}\ngit: [{repo: '${repo}'}]`)).toThrow(/HTTPS/);
    },
  );
});

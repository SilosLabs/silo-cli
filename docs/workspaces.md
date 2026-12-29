# Repeatable workspaces

Check a manifest into your project so another developer can prepare the same checkout, guidance and named sandbox. A manifest can contain several YAML documents separated by `---`. Each `Agent` references a `Workspace` in the same file. Document order does not matter.

## Try a code review

From the SILO source tree, preview the [review example](examples/review.yaml). It pins the SILO repository to a specific commit and adds review instructions outside the checkout.

```bash
silo apply -f docs/examples/review.yaml --dry-run
silo apply -f docs/examples/review.yaml --prepare-only
```

The first command validates the complete manifest and prints paths, Git sources and agent settings. It does not contact Git servers or Docker. The second command prepares the directories using host Git. Neither requires onboarding.

After [onboarding and building the base image](getting-started.md), start the reviewer and give it a task.

```bash
silo apply -f docs/examples/review.yaml
silo run --name reviewer "Read /workspace/AGENTS.md and review src/cli.ts in the source checkout."
silo stop --name reviewer
```

Find the report at `~/.silo/workspaces/silo-review/workspace/review.md`. Stopping an agent leaves its workspace intact. You can also open a shell with `silo connect --name reviewer` while it is running.

## Define a workspace and agents

```yaml
kind: Workspace
name: research
files:
  - path: AGENTS.md
    content: |
      Save findings in notes/ and cite your sources.
  - path: notes/questions.md
    content: What changed in the latest release?
---
kind: Agent
name: writer
workspace: research
resources:
  cpus: 1.5
  memory: 1g
---
kind: Agent
name: browser
workspace: research
framework: crewai
browser: true
```

Build the images first with `silo build` and `silo build --framework crewai --browser`. Save the example as `silo.yaml`, then use `silo apply -f silo.yaml` or `cat silo.yaml | silo apply -f -`.

Both agents see the **same writable directory** at `/workspace`. Give each agent a different workspace name and definition when they need independent copies. Use `silo list` to check running agents. Apply starts sandboxes without submitting a task or opening log terminals.

### Workspace fields

- `name` is required. Resource names use 1–63 lowercase letters, digits or hyphens, starting with a letter or digit. Names must be unique within each kind.
- `files` is an optional list of `path` and literal string `content` pairs. Directories are created automatically.
- `git` is an optional list of public HTTPS repositories. Each item requires `repo`. The checkout directory defaults to the repository name without `.git`. Set `target` to choose a different relative directory.

```yaml
kind: Workspace
name: sources
git:
  - repo: https://github.com/SilosLabs/silo-cli.git
    branch: main
    target: projects/silo
```

Omit `branch` to fetch the remote default HEAD. For reproducible checkouts across machines, use `ref` with a quoted full 40-character commit SHA instead of a branch. The server must allow fetching that commit. Checkouts are shallow. A branch creates a local branch, while HEAD and pinned revisions use a detached checkout.

All destinations are relative to the workspace. Paths cannot traverse parents, enter `.git`, overlap another destination or write through a checkout. Keep guidance files beside repository directories. Unknown keys and unresolved references fail before preparation starts.

### Agent fields

- `name` and `workspace` are required. The name maps to container `silo-<name>`. The name `gateway` is reserved.
- `framework` selects a registered framework. Omit it for the configured base image. `browser: true` requires a framework and its browser image.
- Optional `resources.cpus` and `resources.memory` override the local defaults for this agent. Use a positive CPU count of at least 0.01 and a memory value such as `512m` or `2g`. Browser mode keeps the existing 2 GiB minimum.

## Reapplying and recovery

SILO stages each new workspace privately under `~/.silo/workspaces`. It publishes the directory after setup succeeds and records the definition fingerprint and resolved commits in `<name>/prepared.json`. Only the sibling `<name>/workspace` directory is mounted.

Reapplying the same definition preserves local edits and deletions, even if the remote branch has moved. To fetch a new revision or change the initial files, use a new workspace name and update the agent references. An existing directory with missing or inconsistent setup metadata is left untouched.

A running agent with a matching manifest label is reused. To change its settings, stop the named agent first. Apply refuses to remove stopped or unrelated containers. Review any name collision before removing a container.

Preparation is atomic per workspace. All workspaces are prepared before agents start in document order. If a later step fails, earlier completed workspaces and running agents remain available. Correct the error and reapply.

## Trust and access

Review manifests before applying them. Git runs on the host, outside the inference proxy and its audit log. Setup uses HTTPS with an isolated Git environment, no interactive credentials and no submodule initialization. Keep secrets out of URLs and inline files. Treat checked-out code and agent edits as untrusted.

Agents use the local proxy, integrations and existing egress policy. Apply omits saved extra host mounts and prints suggested framework presets without changing the shared policy. Manage network access separately with `silo policy`. On native Linux, ensure the sandbox user (UID 1001) can write to the bind mount if the host user has a different UID.

The manifest does not accept shell setup commands, private Git credentials, policy overrides, MCP servers, skills or headless goals.

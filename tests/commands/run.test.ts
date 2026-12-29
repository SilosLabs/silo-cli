import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../../src/commands/run.js";
import { readConfig } from "../../src/config/manager.js";
import { SiloConfigSchema } from "../../src/config/schema.js";
import { log } from "../../src/utils/logger.js";

vi.mock("../../src/config/manager.js", () => ({ readConfig: vi.fn() }));
vi.mock("../../src/utils/system.js", () => ({
  assertDockerAvailable: async () => {},
  isContainerRunning: async () => true,
}));
vi.mock("../../src/utils/health.js", () => ({ ensureProxyRunning: async () => {} }));
const stop = vi.fn();
vi.mock("../../src/utils/prompt-listener.js", () => ({ startPromptListener: () => ({ stop }) }));

describe("silo run completion", () => {
  const originalExitCode = process.exitCode;
  let port: number;
  let body: string | Buffer[];
  let status: number;
  const proxy = createServer((req, res) => {
    req.resume();
    res.writeHead(status);
    if (Array.isArray(body)) {
      for (const chunk of body) res.write(chunk);
      res.end();
    } else {
      res.end(body);
    }
  });

  beforeAll(async () => {
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    port = address.port;
  });

  afterAll(() => { proxy.close(); });

  beforeEach(() => {
    process.exitCode = 0;
    stop.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(log, "warn").mockImplementation(() => {});
    vi.spyOn(log, "error").mockImplementation(() => {});
    vi.spyOn(log, "success").mockImplementation(() => {});
    status = 200;
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  async function run(provider: string, stream: boolean) {
    vi.mocked(readConfig).mockReturnValue(SiloConfigSchema.parse({
      llm: { provider, apiKey: "test", model: "test" },
      sandbox: { workspacePath: "/workspace" },
      proxy: { port },
    }));
    await runAgent("test", { maxTurns: 1, stream });
    expect(stop).toHaveBeenCalledOnce();
  }

  it.each([
    ["openai", true, 429, '{"error":{"message":"rate limited"}}'],
    ["anthropic", true, 200, 'data: {"type":"error","error":{"message":"overloaded"}}\n\n'],
    ["openai", false, 200, '{"choices":[{"message":{"content":null}}]}'],
    ["anthropic", false, 200, '{"content":[]}'],
    ["openai", false, 200, "invalid JSON"],
    ["openai", false, 503, '{"choices":[{"message":{"content":"Unavailable"}}]}'],
    ["anthropic", false, 503, '{"content":[{"type":"text","text":"Unavailable"}]}'],
  ] as const)("rejects unusable %s reply %# (stream=%s, HTTP %i)", async (provider, stream, code, reply) => {
    status = code;
    body = reply;
    await run(provider, stream);
    expect(process.exitCode).toBe(1);
    expect(log.error).toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining("reached max turns"));
    expect(log.success).not.toHaveBeenCalled();
  });

  it.each([
    ["openai", false],
    ["openai", true],
    ["anthropic", false],
    ["anthropic", true],
  ] as const)("preserves split UTF-8 in %s replies (stream=%s)", async (provider, stream) => {
    const text = "नमस्ते 🌍 café";
    const reply = provider === "openai"
      ? { choices: [stream ? { delta: { content: text } } : { message: { content: text } }] }
      : stream
        ? { type: "content_block_delta", delta: { type: "text_delta", text } }
        : { content: [{ type: "text", text }] };
    const json = JSON.stringify(reply);
    const bytes = Buffer.from(stream ? `data: ${json}\n\n` : json);
    const split = bytes.indexOf("🌍") + 2;
    body = [bytes.subarray(0, split), bytes.subarray(split)];

    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await run(provider, stream);
    if (stream) expect(output).toHaveBeenCalledWith(text);
    expect(console.log).toHaveBeenCalledWith(text);
    expect(process.exitCode).toBe(0);
  });

  it("still completes successfully on a final answer", async () => {
    body = '{"choices":[{"message":{"role":"assistant","content":"Done"}}]}';
    await run("openai", false);
    expect(process.exitCode).toBe(0);
    expect(log.success).toHaveBeenCalledOnce();
  });

  it("keeps the turn-limit warning for a tool-only turn", async () => {
    body = JSON.stringify({ content: [{ type: "tool_use", id: "t1", name: "unknown", input: {} }] });
    await run("anthropic", false);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("reached max turns"));
    expect(log.error).not.toHaveBeenCalled();
  });
});

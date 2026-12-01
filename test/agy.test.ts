import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.fn();
const spawnSyncMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}));

import { AgyBackend } from "../src/backends/agy.js";
import { BackendQuotaExceededError } from "../src/core/backend.js";

function fakeChild(opts: { stdout?: string; stderr?: string; exitCode?: number }) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdin: { end: ReturnType<typeof vi.fn> };
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = 12345;
  child.stdin = { end: vi.fn() };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();

  queueMicrotask(() => {
    if (opts.stdout) child.stdout.write(opts.stdout);
    if (opts.stderr) child.stderr.write(opts.stderr);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", opts.exitCode ?? 0);
  });
  return child;
}

describe("AgyBackend", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    spawnSyncMock.mockReset();
  });

  it("parses JSON envelope, injects persona only on first turn, and resumes via --conversation", async () => {
    spawnMock.mockReturnValueOnce(
      fakeChild({
        stdout: JSON.stringify({
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "hello back\n",
          num_turns: 1,
        }),
      }),
    );

    const backend = new AgyBackend({
      workspace: "/tmp/ws",
      persona: "Be concise.",
      model: "gemini-4-neon-high",
      effort: "high",
      agyPath: "/usr/local/bin/agy.exe",
      turnTimeoutMinutes: 15,
    });

    const r1 = await backend.runTurn({ prompt: "hi", images: ["/tmp/a.png"] });
    expect(r1).toEqual({ text: "hello back", sessionId: "conv-1", isError: false, numTurns: 1 });

    const [bin1, args1, opts1] = spawnMock.mock.calls[0]!;
    expect(bin1).toBe("/usr/local/bin/agy.exe");
    expect(opts1.cwd).toBe("/tmp/ws");
    expect(opts1.shell).toBe(false);
    expect(args1).toContain("--output-format");
    expect(args1).toContain("json");
    expect(args1).toContain("--print-timeout");
    expect(args1).toContain("15m");
    expect(args1).toContain("--model");
    expect(args1).toContain("gemini-4-neon-high");
    expect(args1).toContain("--effort");
    expect(args1).toContain("high");
    expect(args1).toContain("--dangerously-skip-permissions");
    expect(args1[1]).toContain("<persona>\nBe concise.\n</persona>");
    expect(args1[1]).toContain("/tmp/a.png");

    // Second turn: resumes with --conversation and does not re-inject <persona>
    spawnMock.mockReturnValueOnce(
      fakeChild({
        stdout: JSON.stringify({
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "second reply",
          num_turns: 2,
        }),
      }),
    );
    const r2 = await backend.runTurn({ prompt: "follow up", sessionId: "conv-1" });
    expect(r2).toEqual({ text: "second reply", sessionId: "conv-1", isError: false, numTurns: 2 });
    const [, args2] = spawnMock.mock.calls[1]!;
    expect(args2).toContain("--conversation");
    expect(args2).toContain("conv-1");
    expect(args2[1]).toBe("follow up");
  });

  it("treats SUCCESS with an empty response as a permission soft-denial error", async () => {
    spawnMock.mockReturnValueOnce(
      fakeChild({
        stdout: JSON.stringify({ conversation_id: "conv-2", status: "SUCCESS", response: "" }),
        stderr: "tool write_file required permission and was auto-denied",
      }),
    );

    const backend = new AgyBackend({
      workspace: "/tmp/ws",
      agyPath: "agy.exe",
      dangerouslySkipPermissions: false,
      sandbox: true,
    });
    const res = await backend.runTurn({ prompt: "write a file" });
    expect(res.isError).toBe(true);
    expect(res.sessionId).toBe("conv-2");
    expect(res.text).toContain("权限被自动拒绝");
    expect(res.text).toContain("auto-denied");

    const [, args] = spawnMock.mock.calls[0]!;
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args).toContain("--sandbox");
  });

  it("returns an error result when status is not SUCCESS", async () => {
    spawnMock.mockReturnValueOnce(
      fakeChild({
        stdout: `some log line\n${JSON.stringify({ status: "ERROR", error: "authentication required" })}`,
        exitCode: 3,
      }),
    );

    const backend = new AgyBackend({ workspace: "/tmp/ws", agyPath: "agy.exe" });
    const res = await backend.runTurn({ prompt: "hi" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("authentication required");
  });

  it("throws BackendQuotaExceededError when agy reports quota exhaustion", async () => {
    spawnMock.mockReturnValueOnce(
      fakeChild({
        stdout: JSON.stringify({ status: "ERROR", error: "HTTP 429: usage limit exceeded" }),
        exitCode: 3,
      }),
    );

    const backend = new AgyBackend({ workspace: "/tmp/ws", agyPath: "agy.exe" });
    await expect(backend.runTurn({ prompt: "hi" })).rejects.toBeInstanceOf(BackendQuotaExceededError);
  });
});

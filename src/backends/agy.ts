import { spawn, spawnSync } from "node:child_process";

import { BackendQuotaExceededError, type ReasoningBackend, type TurnRequest, type TurnResult } from "../core/backend.js";
import { createLogger } from "../util/logger.js";

function isUsageQuotaError(message: string): boolean {
  return /\busage limit\b|\bhit your\b.{0,20}\blimit\b|\brate.?limit\b|\b429\b|quota.{0,20}(exceeded|exhausted)/i.test(message);
}

export interface AgyBackendConfig {
  workspace: string;
  /** Injected as a <persona> block on the first turn of each session. */
  persona?: string;
  /** Model slug as listed by `agy models`. */
  model?: string;
  /** Reasoning effort: low | medium | high | xhigh | max (depends on the model). */
  effort?: string;
  /** Path/name of the agy executable. Default "agy" (must be on PATH). */
  agyPath?: string;
  /**
   * true (default): --dangerously-skip-permissions — headless mode cannot
   * prompt for tool approvals, so without this every file write / shell
   * command is auto-denied (agy exits 0 with status SUCCESS but an empty
   * response). false: rely on permissions.allow rules in
   * ~/.gemini/antigravity-cli/settings.json instead.
   */
  dangerouslySkipPermissions?: boolean;
  /** true: pass --sandbox (OS terminal sandbox; no effect where unsupported). */
  sandbox?: boolean;
  turnTimeoutMinutes?: number;
}

/** JSON envelope printed by `agy -p ... --output-format json`. */
interface AgyEnvelope {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  num_turns?: number;
  usage?: { total_tokens?: number };
}

/**
 * Reasoning backend on top of the Antigravity CLI (`agy -p`, resuming with
 * `--conversation <id>`). One process per turn; the prompt is passed as the
 * -p argument (the documented transport) and the JSON envelope is parsed
 * from stdout. Success requires status === "SUCCESS" AND a non-empty
 * response — agy reports SUCCESS with an empty response when a tool call
 * was auto-denied by headless permission policy.
 */
export class AgyBackend implements ReasoningBackend {
  readonly id = "agy";
  private log = createLogger("agy");

  constructor(private cfg: AgyBackendConfig) {}

  async runTurn(req: TurnRequest): Promise<TurnResult> {
    const timeoutMinutes = this.cfg.turnTimeoutMinutes ?? 30;

    const prompt = this.buildPrompt(req);
    const args = ["-p", prompt, "--output-format", "json", "--print-timeout", `${timeoutMinutes}m`];
    if (req.sessionId) args.push("--conversation", req.sessionId);
    if (this.cfg.model) args.push("--model", this.cfg.model);
    if (this.cfg.effort) args.push("--effort", this.cfg.effort);
    if (this.cfg.dangerouslySkipPermissions !== false) args.push("--dangerously-skip-permissions");
    else if (this.cfg.sandbox) args.push("--sandbox");

    const bin = this.cfg.agyPath ?? "agy";
    this.log.debug(`spawn: ${bin} ${args.map((a) => (a.length > 80 ? a.slice(0, 80) + "…" : a)).join(" ")}`);
    // shell:true lets a .cmd shim resolve on Windows. NOTE: cmd.exe caps the
    // command line at 8191 chars — if prompts can grow past that, install
    // agy as a real .exe and set agyPath to it so shell:false is used.
    const isWin = process.platform === "win32";
    const useShell = isWin && !/\.exe$/i.test(bin);
    const child = spawn(bin, useShell ? args.map(quoteWinArg) : args, {
      shell: useShell,
      windowsHide: true,
      cwd: this.cfg.workspace,
    });
    child.stdin.end();

    let sessionId = req.sessionId;
    let stdoutBuf = "";
    let stderrTail = "";
    let killed: "abort" | "timeout" | undefined;

    const killTree = (reason: "abort" | "timeout") => {
      killed = reason;
      if (!child.pid) return;
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        child.kill("SIGTERM");
      }
    };
    const onAbort = () => killTree("abort");
    req.abortSignal?.addEventListener("abort", onAbort, { once: true });
    // Grace on top of agy's own --print-timeout so a stuck process is still reaped.
    const timer = setTimeout(() => killTree("timeout"), (timeoutMinutes + 1) * 60_000);

    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
    });
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });

    const exitCode: number | null = await new Promise((resolve) => {
      child.on("close", (code) => resolve(code));
      child.on("error", (err) => {
        stderrTail = `failed to spawn agy: ${String(err)}`;
        resolve(-1);
      });
    });
    clearTimeout(timer);
    req.abortSignal?.removeEventListener("abort", onAbort);

    if (killed === "abort") throw new Error("aborted");
    if (killed === "timeout") {
      return { text: "任务超时，已终止。", sessionId, isError: true };
    }

    const env = parseEnvelope(stdoutBuf);
    if (env?.conversation_id) sessionId = env.conversation_id;

    // Exit codes: 0 ok, 2 usage error, 3 model/agent call failure (an
    // AGY_ERROR JSON line is printed). status is the authoritative field.
    if (!env || env.status !== "SUCCESS") {
      const detail = env?.error || stderrTail.trim().split("\n").slice(-3).join("\n") || `exit code ${exitCode}`;
      // Surface quota exhaustion so the dispatcher can report it uniformly.
      if (isUsageQuotaError(detail)) throw new BackendQuotaExceededError(this.id);
      return { text: detail, sessionId, isError: true };
    }
    const text = (env.response ?? "").trim();
    if (!text) {
      // Soft denial: a tool needed a permission headless mode cannot prompt
      // for, so it was auto-denied and the turn produced nothing.
      const hint = stderrTail.trim().split("\n").slice(-3).join("\n");
      return {
        text: `agy 返回了空结果（通常是权限被自动拒绝）。${hint ? `\n${hint}` : ""}`,
        sessionId,
        isError: true,
      };
    }
    return { text, sessionId, isError: false, numTurns: env.num_turns };
  }

  private buildPrompt(req: TurnRequest): string {
    let prompt = req.prompt;
    // No headless image flag: reference local files in the prompt and let
    // agy read them with its own file tools (needs the permission policy
    // to allow it).
    for (const image of req.images ?? []) {
      prompt += `\n\n（附带图片，请读取本地文件：${image}）`;
    }
    if (!req.sessionId && this.cfg.persona) {
      prompt = `<persona>\n${this.cfg.persona}\n</persona>\n\n${prompt}`;
    }
    return prompt;
  }
}

/** stdout should be one JSON envelope; tolerate log noise around it. */
function parseEnvelope(stdout: string): AgyEnvelope | undefined {
  const trimmed = stdout.trim();
  try {
    return JSON.parse(trimmed) as AgyEnvelope;
  } catch {
    // Fall back to the last line that looks like the envelope.
    const lines = trimmed.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(line) as AgyEnvelope;
        if (parsed.status !== undefined || parsed.response !== undefined) return parsed;
      } catch {
        // keep looking
      }
    }
    return undefined;
  }
}

/** Quote an argument for cmd.exe when it contains spaces, quotes or newlines. */
function quoteWinArg(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

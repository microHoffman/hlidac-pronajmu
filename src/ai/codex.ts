import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageExtension } from "../http/image.ts";
import { AiError, classifyAiError, type AiProvider, type AiRequest, type AiResponse } from "./provider.ts";

export interface CodexOptions {
  bin: string;
  codexHome: string;
  model: string;
  effort: string;
  timeoutMs: number;
}

/** Codex features this job never needs; switched off to keep the agent small and away from tools. */
const DISABLED_FEATURES = ["apps", "browser_use", "browser_use_external", "in_app_browser", "image_generation", "multi_agent", "goals"];

/**
 * Runs `codex exec` once per request on the ChatGPT subscription login stored in CODEX_HOME.
 * Each call runs in an empty temporary folder with a read-only sandbox, no saved session, the user's Codex
 * config ignored, and only PATH/HOME/CODEX_HOME passed through (no bot tokens in its environment).
 */
export function codexProvider(o: CodexOptions): AiProvider {
  return {
    name: `codex:${o.model}/${o.effort}`,
    async run(req: AiRequest): Promise<AiResponse> {
      const dir = await mkdtemp(join(tmpdir(), "rentals-ai-"));
      try {
        const work = join(dir, "work");
        await mkdir(work);
        await writeFile(join(dir, "schema.json"), JSON.stringify(req.schema));
        const imageArgs: string[] = [];
        for (const [i, img] of req.images.entries()) {
          const path = join(dir, `photo-${i + 1}.${imageExtension(img.contentType)}`);
          await writeFile(path, img.bytes);
          imageArgs.push("-i", path);
        }
        const args = [
          "exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
          "-s", "read-only", "-C", work, "-m", o.model,
          "-c", `model_reasoning_effort=${o.effort}`, "-c", "approval_policy=never", "-c", "web_search=disabled",
          ...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
          "--output-schema", join(dir, "schema.json"), "-o", join(dir, "out.json"),
          ...imageArgs, "--", promptArg(req.prompt),
        ];
        const started = Date.now();
        const { code, stdout, stderr, timedOut } = await run(o.bin, args, {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: process.env.HOME ?? dir,
          CODEX_HOME: o.codexHome,
          LANG: "C.UTF-8",
        }, o.timeoutMs);
        const ms = Date.now() - started;
        const events = parseEvents(stdout);
        if (timedOut) throw new AiError("timeout", `codex timed out after ${Math.round(ms / 1000)} s`);
        if (code !== 0 || events.error) {
          const msg = events.error ?? lastLines(stderr || stdout);
          throw new AiError(classifyAiError(msg), `codex exited ${code}: ${msg}`);
        }
        let text: string;
        try {
          text = await readFile(join(dir, "out.json"), "utf8");
        } catch {
          throw new AiError("bad_output", "codex produced no final message");
        }
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new AiError("bad_output", `codex output is not JSON: ${text.slice(0, 200)}`);
        }
        return { json, model: o.model, ms, ...events.usage };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** A process argument cannot hold NUL; some e-mailed or scraped listing texts contain it, so drop it. */
export function promptArg(prompt: string): string {
  return prompt.replaceAll("\0", "");
}

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-20_000)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new AiError("failed", `cannot start codex (${bin}): ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

interface Usage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** Read the JSONL event stream of `codex exec --json`: token usage and any error message. */
export function parseEvents(stdout: string): { usage: Usage; error?: string } {
  const usage: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let error: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.type === "turn.completed" && e.usage && typeof e.usage === "object") {
      const u = e.usage as Record<string, number>;
      usage.inputTokens += u.input_tokens ?? 0;
      usage.cachedInputTokens += u.cached_input_tokens ?? 0;
      usage.outputTokens += (u.output_tokens ?? 0) + (u.reasoning_output_tokens ?? 0);
    } else if (e.type === "turn.failed" || e.type === "error") {
      const err = (e.error as { message?: string } | undefined)?.message ?? (e.message as string | undefined);
      if (err) error = err;
    }
  }
  return error ? { usage, error } : { usage };
}

function lastLines(s: string): string {
  return s.trim().split("\n").slice(-5).join(" | ").slice(0, 500);
}

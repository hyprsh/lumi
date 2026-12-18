// Notices a model server that hangs and restarts its launchd job (docs/architecture.md, "Processes"). Logs hold the
// component name, the result and a duration, never message text.
import { embed, EmbedError, type EmbedConfig } from "./embed.ts";
import type { LlmConfig } from "./llm.ts";

export type Component = "llm" | "embed" | "voice";
export type Check = () => Promise<void>;
export type Jobs = Partial<Record<Component, string>>;

const CHECK_MS = 60_000;
const FAILURES_DOWN = 2;
const RESTART_PAUSE_MS = 5 * 60_000;
// A cold chat model needs up to about 20 s to load after a restart.
const LLM_TIMEOUT_MS = 30_000;
const OTHER_TIMEOUT_MS = 10_000;

export type HealthOptions = {
  /** A check throws if its component does not answer. Only the components in here are watched. */
  checks: Partial<Record<Component, Check>>;
  /** The launchd label of each component. Without one, a down component is not restarted. */
  jobs: Jobs;
  /** True while a reply is generated: the chat model is alive then and gets no check. */
  busy: () => boolean;
  /** Runs `launchctl kickstart -k` and resolves with its exit code. */
  restart?: (label: string) => Promise<number>;
  now?: () => number;
  /** Calls `fn` every `ms` until the returned function is called. */
  schedule?: (fn: () => void, ms: number) => () => void;
};
export type Health = ReturnType<typeof createHealth>;

/** Runs a command and resolves with its exit code. After `timeoutMs` it is killed, which is a non-zero code. */
export async function spawnJob(command: string[], timeoutMs = 30_000): Promise<number> {
  const process = Bun.spawn(command, { stdout: "ignore", stderr: "ignore", timeout: timeoutMs });
  return await process.exited;
}

export const kickstart = (label: string) =>
  spawnJob(["launchctl", "kickstart", "-k", `gui/${globalThis.process.getuid?.()}/${label}`]);

export function createHealth(options: HealthOptions) {
  const { checks, jobs, busy, restart = kickstart, now = Date.now } = options;
  const schedule =
    options.schedule ??
    ((fn, ms) => {
      const timer = setInterval(fn, ms);
      return () => clearInterval(timer);
    });
  const failures = new Map<Component, number>();
  const restartedAt = new Map<Component, number>();

  async function checkOne(component: Component, check: Check) {
    const started = now();
    let error: unknown;
    try {
      await check();
    } catch (caught) {
      error = caught;
    }
    const ms = now() - started;
    const before = failures.get(component) ?? 0;
    if (!error) {
      failures.set(component, 0);
      if (before >= FAILURES_DOWN) console.log(`health ${component}: up again, ${ms} ms`);
      return;
    }
    const count = before + 1;
    failures.set(component, count);
    if (count < FAILURES_DOWN) {
      console.log(`health ${component}: check failed, ${ms} ms`);
      return;
    }
    if (count === FAILURES_DOWN) console.log(`health ${component}: down, ${ms} ms`);
    const label = jobs[component];
    const last = restartedAt.get(component);
    if (!label || (last !== undefined && now() - last < RESTART_PAUSE_MS)) return;
    restartedAt.set(component, now());
    try {
      const code = await restart(label);
      console.log(`health ${component}: restart ${label} ${code === 0 ? "done" : `failed with exit code ${code}`}`);
    } catch {
      console.log(`health ${component}: restart ${label} failed`);
    }
  }

  /** One round of checks. */
  async function tick() {
    const due = (Object.entries(checks) as [Component, Check][]).filter(
      ([component]) => component !== "llm" || !busy(),
    );
    await Promise.all(due.map(([component, check]) => checkOne(component, check)));
  }

  return {
    tick,
    /** True once a component failed its checks twice in a row and has not answered since. */
    degraded: () => [...failures.values()].some((count) => count >= FAILURES_DOWN),
    start: () => schedule(() => void tick(), CHECK_MS),
  };
}

/** One token of the chat model. Only a timeout, a refused connection or a 5xx answer is a failure. */
export function chatCheck(config: LlmConfig, timeoutMs = LLM_TIMEOUT_MS): Check {
  return async () => {
    const response = await fetch(`${config.url}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.arrayBuffer();
    if (response.status >= 500) throw new Error(`status ${response.status}`);
  };
}

/** One embedding of a fixed word, with the same failure rule as `chatCheck`. */
export function embedCheck(config: EmbedConfig, timeoutMs = OTHER_TIMEOUT_MS): Check {
  return async () => {
    try {
      await embed({ ...config, timeoutMs }, ["Hi"], "query");
    } catch (error) {
      if (error instanceof EmbedError && error.status !== undefined && error.status < 500) return;
      throw error;
    }
  };
}

/** Opens the voice worker's socket and closes it again. */
export function voiceCheck(url: string, timeoutMs = OTHER_TIMEOUT_MS): Check {
  return () =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const timer = setTimeout(() => settle(new Error("timeout")), timeoutMs);
      function settle(error?: Error) {
        clearTimeout(timer);
        socket.onopen = socket.onerror = socket.onclose = null;
        socket.close();
        if (error) reject(error);
        else resolve();
      }
      socket.onopen = () => settle();
      socket.onerror = socket.onclose = () => settle(new Error("not reachable"));
    });
}

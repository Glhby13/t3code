// Author / Agent: Claude Code (claude-sonnet-5-5), updated Antigravity (Gemini 4 Neon)
// Quota only from official `agy usage --json` (fallback `agy -p /usage`) inside sandbox-exec,
// reusing fresh shared ~/.agent-usage-bar/agy-cache.json (<10m) and respecting shared circuit breaker
// (agy-backoff.json) & lock (agy-probe.lock). No credentials or internal Google APIs.

// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodePath from "node:path";

import type {
  AntigravitySettings,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Print-mode /usage is non-interactive since 1.1.11; 1.5.1 is what upstream requires.
const MIN_VERSION = [1, 5, 1] as const;
const READ_TIMEOUT = "30 seconds";

// On macOS this unattended read must not open a browser (`agy` starts OAuth when sign-in
// takes over ~10s) or start MCP servers, so their launchers and config files are denied.
// The Keychain stays readable; if the sandbox cannot start, `agy` does not run.
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const NO_BROWSER_PROFILE =
  "(version 1)(allow default)(deny lsopen)(deny appleevent-send)" +
  '(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))' +
  '(deny file-read* file-write* (regex #"/mcp(_config)?\\.json$"))';
// sandbox-exec reports EX_OSERR when it cannot start the sandbox or the program.
const SANDBOX_START_FAILED = 71;

const BUCKETS = {
  "gemini-5h": { family: "Gemini", kind: "session", minutes: 300, window: "5h" },
  "gemini-weekly": { family: "Gemini", kind: "weekly", minutes: 10_080, window: "weekly" },
  "3p-5h": { family: "Claude & GPT (shared)", kind: "session", minutes: 300, window: "5h" },
  "3p-weekly": {
    family: "Claude & GPT (shared)",
    kind: "weekly",
    minutes: 10_080,
    window: "weekly",
  },
} as const;
type BucketId = keyof typeof BUCKETS;
const isBucketId = (id: string): id is BucketId => Object.hasOwn(BUCKETS, id);

const UsageOutput = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  // A turn or a token means "/usage" reached a model instead of running as a command.
  num_turns: Schema.Literal(0),
  usage: Schema.Struct({ total_tokens: Schema.Literal(0) }),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          buckets: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              window: Schema.optionalKey(Schema.String),
              disabled: Schema.optionalKey(Schema.Boolean),
              remaining_fraction: Schema.optionalKey(Schema.Number),
              reset_time: Schema.optionalKey(Schema.NullOr(Schema.String)),
              description: Schema.optionalKey(Schema.NullOr(Schema.String)),
            }),
          ),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

export function supportsAntigravityUsageCommand(versionOutput: string): boolean {
  const match = /^\s*(?:agy\s+)?v?(\d+)\.(\d+)\.(\d+)\s*$/.exec(versionOutput);
  if (!match) return false;
  for (let index = 0; index < MIN_VERSION.length; index++) {
    const difference = Number(match[index + 1]) - MIN_VERSION[index]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/** Returns undefined when the output is not exactly the known format. */
export function antigravityUsageWindows(
  stdout: string,
  nowMs: number,
): ReadonlyArray<ServerProviderUsageWindow> | undefined {
  const decoded = Option.getOrUndefined(decodeUsageOutput(stdout));
  if (!decoded) return undefined;
  const seen = new Set<BucketId>();
  const windows: Array<ServerProviderUsageWindow> = [];
  for (const bucket of decoded.command.data.groups.flatMap((group) => group.buckets)) {
    const id = bucket.id;
    if (!isBucketId(id)) continue; // a new pool never stands in for a known one
    const known = BUCKETS[id];
    if (seen.has(id) || bucket.window !== known.window) return undefined;
    seen.add(id);
    // "Does not apply" is not "100% available".
    if (bucket.disabled === true) continue;
    const remaining = bucket.remaining_fraction;
    if (remaining === undefined || !(remaining >= 0 && remaining <= 1)) return undefined;
    let resetsAt: string | undefined;
    if (typeof bucket.reset_time === "string") {
      const parsed = /(?:Z|[+-]\d{2}:\d{2})$/.test(bucket.reset_time)
        ? Option.getOrUndefined(DateTime.make(bucket.reset_time))
        : undefined;
      if (!parsed) return undefined;
      // An untouched bucket reports a rolling full-window reset, not a real one.
      const untouched =
        remaining === 1 &&
        !bucket.description &&
        Math.abs(DateTime.toEpochMillis(parsed) - nowMs - known.minutes * 60_000) <= 60_000;
      if (!untouched) resetsAt = DateTime.formatIso(parsed);
    }
    windows.push({
      id,
      label: `${known.family} · ${known.kind === "weekly" ? "Weekly" : "5-hour"}`,
      kind: known.kind,
      usedPercent: (1 - remaining) * 100,
      windowDurationMins: known.minutes,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return seen.size === Object.keys(BUCKETS).length ? windows : undefined;
}

const SHARED_CACHE_TTL_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 60 * 1000;

function readSharedBarCache(
  home: string | undefined,
  nowMs: number,
): { checkedAt: string; windows: ServerProviderUsageWindow[] } | undefined {
  if (!home) return undefined;
  const cachePath = NodePath.join(home, ".agent-usage-bar", "agy-cache.json");
  try {
    if (!NodeFS.existsSync(cachePath)) return undefined;
    const raw = JSON.parse(NodeFS.readFileSync(cachePath, "utf8")) as {
      updatedAt?: string;
      groups?: Array<{
        name?: string;
        buckets?: Array<{
          id?: string;
          title?: string;
          windowKey?: string;
          usedPct?: number;
          resetsAt?: string;
          disabled?: boolean;
        }>;
      }>;
    };
    const stat = NodeFS.statSync(cachePath);
    const updatedMs = raw.updatedAt ? Date.parse(raw.updatedAt) : stat.mtimeMs;
    if (
      !Number.isFinite(updatedMs) ||
      nowMs - updatedMs < 0 ||
      nowMs - updatedMs > SHARED_CACHE_TTL_MS
    ) {
      return undefined;
    }
    const windows: ServerProviderUsageWindow[] = [];
    for (const group of raw.groups ?? []) {
      const gName = (group.name ?? "").toLowerCase().includes("gemini")
        ? "Gemini"
        : (group.name ?? "").toLowerCase().includes("claude") &&
            (group.name ?? "").toLowerCase().includes("gpt")
          ? "Claude & GPT"
          : group.name?.trim() || "Antigravity";
      for (const b of group.buckets ?? []) {
        if (!b.id || b.disabled || typeof b.usedPct !== "number" || !Number.isFinite(b.usedPct))
          continue;
        const win = (b.windowKey ?? "").toLowerCase();
        const kind: ServerProviderUsageWindow["kind"] =
          win === "5h" || win === "session"
            ? "session"
            : win === "weekly" || win === "7d"
              ? "weekly"
              : "other";
        const mins = win === "5h" ? 300 : win === "weekly" ? 10080 : undefined;
        const label =
          win === "5h" || b.id.endsWith("-5h")
            ? `${gName} · 5-hour`
            : win === "weekly" || b.id.endsWith("-weekly")
              ? `${gName} · Weekly`
              : `${gName} · ${b.title || b.id}`;
        const parsedReset = b.resetsAt ? DateTime.make(b.resetsAt) : Option.none();
        const resetsAt = Option.isSome(parsedReset)
          ? DateTime.formatIso(parsedReset.value)
          : undefined;
        windows.push({
          id: b.id,
          label,
          kind,
          usedPercent: Math.max(0, Math.min(100, b.usedPct)),
          ...(resetsAt ? { resetsAt } : {}),
          ...(mins !== undefined ? { windowDurationMins: mins } : {}),
        });
      }
    }
    if (windows.length === 0) return undefined;
    return { checkedAt: DateTime.formatIso(DateTime.makeUnsafe(updatedMs)), windows };
  } catch {
    return undefined;
  }
}

function isSharedBackoffBlocked(home: string | undefined, nowMs: number): boolean {
  if (!home) return false;
  const backoffPath = NodePath.join(home, ".agent-usage-bar", "agy-backoff.json");
  try {
    if (!NodeFS.existsSync(backoffPath)) return false;
    const raw = JSON.parse(NodeFS.readFileSync(backoffPath, "utf8")) as {
      hardPaused?: boolean;
      nextAllowedEpoch?: number;
    };
    return Boolean(raw.hardPaused) || nowMs / 1000 < Number(raw.nextAllowedEpoch ?? 0);
  } catch {
    return false;
  }
}

function recordSharedBackoff(
  home: string | undefined,
  nowMs: number,
  ok: boolean,
  errMsg = "",
): void {
  if (!home) return;
  const barDir = NodePath.join(home, ".agent-usage-bar");
  const backoffPath = NodePath.join(barDir, "agy-backoff.json");
  try {
    let prev = {
      consecutiveFailures: 0,
      nextAllowedEpoch: 0,
      hardPaused: false,
      lastError: null as string | null,
    };
    if (NodeFS.existsSync(backoffPath)) {
      try {
        const parsed = JSON.parse(NodeFS.readFileSync(backoffPath, "utf8")) as Partial<typeof prev>;
        prev = {
          consecutiveFailures: Number(parsed.consecutiveFailures ?? 0),
          nextAllowedEpoch: Number(parsed.nextAllowedEpoch ?? 0),
          hardPaused: Boolean(parsed.hardPaused),
          lastError: typeof parsed.lastError === "string" ? parsed.lastError : null,
        };
      } catch {
        // ignore
      }
    }
    if (ok) {
      if (!prev.consecutiveFailures && !prev.hardPaused && !prev.nextAllowedEpoch) return;
      prev = { consecutiveFailures: 0, nextAllowedEpoch: 0, hardPaused: false, lastError: null };
    } else {
      const low = errMsg.toLowerCase();
      const isAuthTos =
        low.includes("403") ||
        low.includes("permission_denied") ||
        low.includes("tos_violation") ||
        low.includes("suspended") ||
        low.includes("unauthorized") ||
        low.includes("forbidden");
      const failures = prev.consecutiveFailures + 1;
      const nowSec = nowMs / 1000;
      if (isAuthTos) {
        prev = {
          consecutiveFailures: failures,
          nextAllowedEpoch: nowSec + 86400,
          hardPaused: true,
          lastError: errMsg.slice(0, 200),
        };
      } else {
        const delay = Math.min(7200, 900 * Math.pow(2, Math.min(3, Math.max(0, failures - 1))));
        prev = {
          consecutiveFailures: failures,
          nextAllowedEpoch: nowSec + delay,
          hardPaused: false,
          lastError: errMsg.slice(0, 200),
        };
      }
    }
    NodeFS.mkdirSync(barDir, { recursive: true });
    const tmp = `${backoffPath}.tmp`;
    NodeFS.writeFileSync(tmp, JSON.stringify(prev, null, 2), { mode: 0o600 });
    NodeFS.renameSync(tmp, backoffPath);
  } catch {
    // ignore
  }
}

function acquireSharedLock(home: string | undefined, nowMs: number): string | undefined | false {
  if (!home) return undefined;
  const barDir = NodePath.join(home, ".agent-usage-bar");
  const lockPath = NodePath.join(barDir, "agy-probe.lock");
  try {
    NodeFS.mkdirSync(barDir, { recursive: true });
    if (NodeFS.existsSync(lockPath) && nowMs - NodeFS.statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
      try {
        NodeFS.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
    const fd = NodeFS.openSync(lockPath, "wx", 0o600);
    try {
      NodeFS.writeSync(fd, `${process.pid}\n`);
    } finally {
      NodeFS.closeSync(fd);
    }
    return lockPath;
  } catch {
    return false;
  }
}

function releaseSharedLock(lockPath: string | undefined | false): void {
  if (typeof lockPath !== "string") return;
  try {
    NodeFS.unlinkSync(lockPath);
  } catch {
    // ignore
  }
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly binaryPath: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  readonly hasInstanceEnvironment: boolean;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sandboxed = (yield* HostProcess.Platform) === "darwin";
  const binary = input.binaryPath.trim() || "agy";
  // The CLI must answer for its own sign-in, never for a T3 session profile.
  const environment = { ...input.environment };
  delete environment.GEMINI_HOME;
  const sharedHome = environment.HOME;

  const run = (args: ReadonlyArray<string>) =>
    spawnAndCollect(
      binary,
      ChildProcess.make(
        sandboxed ? SANDBOX_EXEC : binary,
        sandboxed ? ["-p", NO_BROWSER_PROFILE, binary, ...args] : [...args],
        {
          cwd: NodeOS.tmpdir(),
          env: environment,
          extendEnv: false,
        },
      ),
    ).pipe(Effect.scoped, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

  const read = Effect.gen(function* () {
    const startNow = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(startNow);
    const checkedAt = DateTime.formatIso(startNow);
    const failed = (reason: "unsupported" | "probeFailed", message: string) =>
      makeUnavailableUsageLimits({ checkedAt, reason, message });

    if (input.authMethod !== "oauth-personal" || input.hasInstanceEnvironment) {
      return failed(
        "unsupported",
        "Antigravity limits are shown only for the personal Google sign-in without instance environment variables.",
      );
    }

    // 1. Reuse fresh shared cache from AgentUsageBar (< 10m, 0 subprocess, 0 network)
    const cached = readSharedBarCache(sharedHome, nowMs);
    if (cached) {
      return makeUsageLimits({ checkedAt: cached.checkedAt, windows: cached.windows });
    }

    // 2. Respect shared circuit breaker & exponential backoff
    if (isSharedBackoffBlocked(sharedHome, nowMs)) {
      return failed(
        "probeFailed",
        "Antigravity quota sync paused/cooling down after a recent error.",
      );
    }

    const lockPath = acquireSharedLock(sharedHome, nowMs);
    if (lockPath === false) {
      return failed("probeFailed", "Another Antigravity usage sync is already in progress.");
    }

    const runLocked = Effect.gen(function* () {
      const version = yield* run(["--version"]);
      if (sandboxed && version.code === SANDBOX_START_FAILED) {
        return failed("probeFailed", "Antigravity limits could not be read from the agy CLI.");
      }
      if (version.code !== 0 || !supportsAntigravityUsageCommand(version.stdout)) {
        return failed("unsupported", "Antigravity limits need the agy CLI 1.5.1 or newer.");
      }
      // Prefer dedicated official subcommand `agy usage --json`; fallback to `-p /usage` for older CLIs
      let result = yield* run(["usage", "--json"]);
      if (result.code !== 0 || !result.stdout.trim()) {
        result = yield* run(["-p", "/usage", "--output-format", "json"]);
      }
      const now = yield* DateTime.now;
      const windows =
        result.code === 0
          ? antigravityUsageWindows(result.stdout, DateTime.toEpochMillis(now))
          : undefined;
      if (windows && windows.length > 0) {
        recordSharedBackoff(sharedHome, DateTime.toEpochMillis(now), true);
        return makeUsageLimits({ checkedAt, windows });
      }
      recordSharedBackoff(
        sharedHome,
        DateTime.toEpochMillis(now),
        false,
        result.stderr || `exit ${result.code}`,
      );
      return failed("probeFailed", "Antigravity did not return usable quota information.");
    }).pipe(Effect.ensuring(Effect.sync(() => releaseSharedLock(lockPath))));

    return yield* runLocked;
  });

  const probe: Effect.Effect<ServerProviderUsageLimits> = read.pipe(
    Effect.timeout(READ_TIMEOUT),
    Effect.catchCause(() =>
      Effect.map(DateTime.now, (now) =>
        makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(now),
          reason: "probeFailed",
          message: "Antigravity limits could not be read from the agy CLI.",
        }),
      ),
    ),
  );

  // Nothing is cached here, so a changed sign-in has nothing to clear.
  return { probe, clear: Effect.void };
});

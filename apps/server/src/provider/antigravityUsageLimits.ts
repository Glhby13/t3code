// Policy-aligned Antigravity usage probe (Google Antigravity Additional Terms of Service Sec. 6).
// Never reads OAuth tokens (acp_token.json / Keychain) and never calls undocumented cloudcode-pa
// HTTP endpoints. Instead:
// 1. Reuses fresh shared ~/.agent-usage-bar/agy-cache.json (< 10m) for 0-cost reads.
// 2. Respects shared circuit breaker & exponential backoff (~/.agent-usage-bar/agy-backoff.json)
//    and cross-process lock (~/.agent-usage-bar/agy-probe.lock).
// 3. Invokes the official unmodified `agy usage --json` CLI (fallback `agy -p "/usage" --output-format json`)
//    inside macOS `sandbox-exec` (blocks browser popups & MCP startup, fail-closed on num_turns/total_tokens != 0).
import type { AntigravitySettings, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { execFile } from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs";
import * as os from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";

import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

class AgyProbeError extends Schema.TaggedError<AgyProbeError>()("AgyProbeError", {
  message: Schema.String,
}) {}

export function antigravityUserAgent(platform: NodeJS.Platform, architecture: NodeJS.Architecture) {
  return `antigravity/hub/2.24.0 (aidev_client; os_type=${platform}; arch=${architecture}; cl=963137146)`;
}

const SHARED_CACHE_TTL_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 60 * 1000;
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const SANDBOX_PROFILE =
  "(version 1)(allow default)(deny lsopen)(deny appleevent-send)" +
  '(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))' +
  '(deny file-read* file-write* (regex #"/mcp(_config)?\\.json$"))';

const SUMMARY_WINDOW_MINS = new Map<string, number>([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);

// --- Pure exported helpers retained for downstream callers (e.g. cliproxyApi.ts) ---

const UserInfo = Schema.Struct({ id: Schema.NonEmptyString });
const Quota = Schema.Struct({
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
});
const Bucket = Schema.Struct({
  ...Quota.fields,
  bucketId: Schema.NonEmptyString,
  window: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});
const Summary = Schema.Struct({
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        displayName: Schema.optional(Schema.String),
        buckets: Schema.optional(Schema.Array(Bucket)),
      }),
    ),
  ),
  buckets: Schema.optional(Schema.Array(Bucket)),
});

const decodeUserInfo = Schema.decodeUnknownEffect(UserInfo);
const decodeSummary = Schema.decodeUnknownEffect(Summary);

function iso(value: string | undefined): string | undefined {
  const parsed = value ? DateTime.make(value) : Option.none();
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function quotaWindow(
  id: string,
  label: string,
  quota: typeof Quota.Type,
  kind: ServerProviderUsageWindow["kind"] = "other",
  windowDurationMins?: number,
): ServerProviderUsageWindow | undefined {
  if (quota.remainingFraction === undefined || !Number.isFinite(quota.remainingFraction)) {
    return undefined;
  }
  const resetsAt = iso(quota.resetTime);
  return {
    id,
    label,
    kind,
    usedPercent: (1 - Math.max(0, Math.min(1, quota.remainingFraction))) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

function summaryResetTime(
  bucket: typeof Bucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  const untouched =
    bucket.remainingFraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(Date.parse(bucket.resetTime ?? "") - requestedAt - windowDurationMins * 60_000) <=
      60_000;
  return untouched ? undefined : bucket.resetTime;
}

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(text),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

/** Keys an account by its Google ID, which matches across machines and hubs; refresh tokens do not. */
export const antigravityAccountFingerprint = (userInfo: unknown) =>
  decodeUserInfo(userInfo).pipe(Effect.flatMap((info) => sha256(`google-account\0${info.id}`)));

function summaryWindows(summary: typeof Summary.Type, requestedAt: number) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = summary.groups?.some((group) => group.buckets?.length)
    ? summary.groups
    : [{ buckets: summary.buckets }];
  for (const group of groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      const family = bucket.bucketId.startsWith("gemini-argon-")
        ? group.displayName?.trim() || "Gemini Argon"
        : bucket.bucketId.startsWith("gemini-carbon-")
          ? group.displayName?.trim() || "Gemini Carbon"
          : bucket.bucketId.startsWith("gemini-")
            ? "Gemini"
            : bucket.bucketId.startsWith("3p-")
              ? "Claude & GPT (shared)"
              : group.displayName?.trim() || bucket.bucketId;
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
      const window = quotaWindow(
        bucket.bucketId,
        `${family} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.displayName?.trim() || "Quota"}`,
        { ...bucket, resetTime: summaryResetTime(bucket, windowDurationMins, requestedAt) },
        weekly ? "weekly" : session ? "session" : "other",
        windowDurationMins,
      );
      if (window) windows.set(window.id, window);
    }
  }
  return [...windows.values()];
}

/** Windows from a `retrieveUserQuotaSummary` answer requested at `requestedAt`. */
export const antigravitySummaryWindows = (response: unknown, requestedAt: number) =>
  decodeSummary(response).pipe(Effect.map((summary) => summaryWindows(summary, requestedAt)));

// --- Policy-aligned official `agy usage --json` + shared cache/lock/backoff ---

interface BackoffState {
  consecutiveFailures: number;
  nextAllowedEpoch: number;
  hardPaused: boolean;
  lastError: string | null;
}

interface AgyCliPayload {
  status?: string;
  num_turns?: number;
  usage?: { total_tokens?: number };
  command?: {
    name?: string;
    data?: {
      groups?: Array<{
        name?: string;
        buckets?: Array<{
          id?: string;
          name?: string;
          description?: string;
          window?: string;
          remaining_fraction?: number;
          reset_time?: string;
          disabled?: boolean;
        }>;
      }>;
    };
  };
}

interface SharedBarCache {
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
}

export type AgyRunner = (args: ReadonlyArray<string>) => Promise<{ stdout: string; stderr: string }>;

function parseJsonSafe<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function parseVersion(text: string): [number, number, number] | undefined {
  const match = text.trim().match(/^(?:agy\s+)?v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionSafe(ver: [number, number, number] | undefined): boolean {
  if (!ver) return false;
  if (ver[0] !== 1) return ver[0] > 1;
  if (ver[1] !== 5) return ver[1] > 5;
  return ver[2] >= 1;
}

function locateAgyBinary(): string | undefined {
  const home = os.homedir();
  const candidates = [
    process.env.T3_ROUTER_AGY_BIN,
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    path.join(home, ".local", "bin", "agy"),
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function defaultRunSandboxed(agyBin: string): AgyRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      const home = os.homedir();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        PATH: `${path.join(home, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      };
      const useSandbox = process.platform === "darwin" && fs.existsSync(SANDBOX_EXEC);
      const bin = useSandbox ? SANDBOX_EXEC : agyBin;
      const argv = useSandbox ? ["-p", SANDBOX_PROFILE, agyBin, ...args] : [...args];
      execFile(
        bin,
        argv,
        { cwd: os.tmpdir(), env, timeout: 35_000, maxBuffer: 512 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = (stderr || err.message || "agy execution failed").trim();
            reject(new Error(msg));
            return;
          }
          resolve({ stdout, stderr });
        },
      );
    });
}

function windowKind(win: string | undefined): ServerProviderUsageWindow["kind"] {
  if (win === "5h" || win === "session") return "session";
  if (win === "weekly" || win === "7d") return "weekly";
  return "other";
}

function cleanGroupLabel(groupName: string | undefined): string {
  const low = (groupName ?? "").toLowerCase();
  if (low.includes("gemini")) return "Gemini";
  if (low.includes("claude") && low.includes("gpt")) return "Claude & GPT";
  return groupName?.trim() || "Antigravity";
}

function cleanWindowLabel(
  groupName: string | undefined,
  win: string | undefined,
  rawName: string | undefined,
  id: string,
): string {
  const g = cleanGroupLabel(groupName);
  if (win === "5h" || id.endsWith("-5h")) return `${g} · 5-hour`;
  if (win === "weekly" || id.endsWith("-weekly")) return `${g} · Weekly`;
  const suffix = rawName?.replace(/\s*Remaining$/i, "").trim() || id;
  return `${g} · ${suffix}`;
}

function parseSharedBarCache(
  barDir: string,
  nowMs: number,
): { checkedAt: string; windows: ServerProviderUsageWindow[] } | undefined {
  const cachePath = path.join(barDir, "agy-cache.json");
  try {
    if (!fs.existsSync(cachePath)) return undefined;
    const raw = parseJsonSafe<SharedBarCache>(fs.readFileSync(cachePath, "utf8"));
    if (!raw) return undefined;
    const stat = fs.statSync(cachePath);
    const updatedMs = raw.updatedAt ? Date.parse(raw.updatedAt) : stat.mtimeMs;
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs < 0 || nowMs - updatedMs > SHARED_CACHE_TTL_MS) {
      return undefined;
    }
    if (!Array.isArray(raw.groups) || raw.groups.length === 0) return undefined;
    const windows: ServerProviderUsageWindow[] = [];
    for (const group of raw.groups) {
      for (const b of group.buckets ?? []) {
        if (!b.id || b.disabled) continue;
        if (typeof b.usedPct !== "number" || !Number.isFinite(b.usedPct)) continue;
        const win = b.windowKey ?? "";
        const mins = SUMMARY_WINDOW_MINS.get(win);
        const resetsAt = iso(b.resetsAt);
        windows.push({
          id: b.id,
          label: cleanWindowLabel(group.name, win, b.title, b.id),
          kind: windowKind(win),
          usedPercent: Math.max(0, Math.min(100, b.usedPct)),
          ...(resetsAt ? { resetsAt } : {}),
          ...(mins !== undefined ? { windowDurationMins: mins } : {}),
        });
      }
    }
    if (windows.length === 0) return undefined;
    return {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(updatedMs)),
      windows,
    };
  } catch {
    return undefined;
  }
}

function loadBackoff(barDir: string): BackoffState {
  const backoffPath = path.join(barDir, "agy-backoff.json");
  try {
    if (!fs.existsSync(backoffPath)) {
      return { consecutiveFailures: 0, nextAllowedEpoch: 0, hardPaused: false, lastError: null };
    }
    const raw = parseJsonSafe<Partial<BackoffState>>(fs.readFileSync(backoffPath, "utf8"));
    return {
      consecutiveFailures: Number(raw?.consecutiveFailures ?? 0),
      nextAllowedEpoch: Number(raw?.nextAllowedEpoch ?? 0),
      hardPaused: Boolean(raw?.hardPaused),
      lastError: typeof raw?.lastError === "string" ? raw.lastError : null,
    };
  } catch {
    return { consecutiveFailures: 0, nextAllowedEpoch: 0, hardPaused: false, lastError: null };
  }
}

function saveBackoff(barDir: string, state: BackoffState): void {
  const backoffPath = path.join(barDir, "agy-backoff.json");
  try {
    fs.mkdirSync(barDir, { recursive: true });
    const tmp = `${backoffPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, backoffPath);
  } catch {
    // ignore
  }
}

function recordBackoff(barDir: string, nowMs: number, ok: boolean, errMsg = ""): void {
  const prev = loadBackoff(barDir);
  if (ok) {
    if (prev.consecutiveFailures > 0 || prev.hardPaused || prev.nextAllowedEpoch > 0) {
      saveBackoff(barDir, { consecutiveFailures: 0, nextAllowedEpoch: 0, hardPaused: false, lastError: null });
    }
    return;
  }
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
    saveBackoff(barDir, {
      consecutiveFailures: failures,
      nextAllowedEpoch: nowSec + 86400,
      hardPaused: true,
      lastError: errMsg.slice(0, 200),
    });
  } else {
    const shift = Math.min(3, Math.max(0, failures - 1));
    const delay = Math.min(7200, 900 * Math.pow(2, shift));
    saveBackoff(barDir, {
      consecutiveFailures: failures,
      nextAllowedEpoch: nowSec + delay,
      hardPaused: false,
      lastError: errMsg.slice(0, 200),
    });
  }
}

function acquireLock(barDir: string, nowMs: number): string | undefined {
  const lockPath = path.join(barDir, "agy-probe.lock");
  try {
    fs.mkdirSync(barDir, { recursive: true });
    if (fs.existsSync(lockPath)) {
      const stat = fs.statSync(lockPath);
      if (nowMs - stat.mtimeMs > LOCK_STALE_MS) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
      }
    }
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeSync(fd, `${process.pid}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return lockPath;
  } catch {
    return undefined;
  }
}

function parseAgyCliPayload(payload: AgyCliPayload, nowMs: number): ServerProviderUsageWindow[] | undefined {
  if (
    payload.status !== "SUCCESS" ||
    payload.num_turns !== 0 ||
    payload.usage?.total_tokens !== 0 ||
    payload.command?.name !== "usage" ||
    !Array.isArray(payload.command.data?.groups)
  ) {
    return undefined;
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of payload.command.data.groups) {
    for (const b of group.buckets ?? []) {
      if (!b.id || b.disabled) continue;
      if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) continue;
      const frac = Math.max(0, Math.min(1, b.remaining_fraction));
      const win = (b.window ?? "").toLowerCase();
      const mins = SUMMARY_WINDOW_MINS.get(win);
      const parsedReset = iso(b.reset_time);
      const resetMs = parsedReset ? Date.parse(parsedReset) : Number.NaN;
      const untouched =
        frac === 1 &&
        !b.description &&
        mins !== undefined &&
        Number.isFinite(resetMs) &&
        Math.abs(resetMs - nowMs - mins * 60_000) <= 60_000;
      const validReset = parsedReset && !untouched && Number.isFinite(resetMs) && resetMs > nowMs ? parsedReset : undefined;
      windows.push({
        id: b.id,
        label: cleanWindowLabel(group.name, win, b.name, b.id),
        kind: windowKind(win),
        usedPercent: (1 - frac) * 100,
        ...(validReset ? { resetsAt: validReset } : {}),
        ...(mins !== undefined ? { windowDurationMins: mins } : {}),
      });
    }
  }
  return windows;
}

async function runOfficialAgyProbe(
  runner: AgyRunner,
  barDir: string,
  lockPath: string,
  nowMs: number,
  checkedAt: string,
) {
  try {
    const verOut = await runner(["--version"]);
    if (!isVersionSafe(parseVersion(verOut.stdout))) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Upgrade Antigravity CLI (agy >= 1.5.1) for safe 0-token usage.",
      });
    }
    let out: { stdout: string; stderr: string };
    try {
      out = await runner(["usage", "--json"]);
    } catch (primaryErr) {
      const msg = primaryErr instanceof Error ? primaryErr.message.toLowerCase() : "";
      if (msg.includes("unknown") || msg.includes("usage of agy") || msg.includes("flag provided")) {
        out = await runner(["-p", "/usage", "--output-format", "json"]);
      } else {
        throw primaryErr;
      }
    }
    const payload = parseJsonSafe<AgyCliPayload>(out.stdout);
    const windows = payload ? parseAgyCliPayload(payload, nowMs) : undefined;
    if (!windows || windows.length === 0) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity CLI did not return usable quota information.",
      });
    }
    recordBackoff(barDir, nowMs, true);
    return makeUsageLimits({ checkedAt, windows });
  } catch (err) {
    recordBackoff(barDir, nowMs, false, err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

export const makeAntigravityUsageProbe = Effect.fn("AntigravityUsageProbe.make")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly barDir?: string;
  readonly runAgy?: AgyRunner;
}) {
  const barDir = input.barDir ?? path.join(os.homedir(), ".agent-usage-bar");

  const read = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }

    // 1. Reuse fresh shared cache from AgentUsageBar (0 subprocess, 0 network)
    const cached = parseSharedBarCache(barDir, nowMs);
    if (cached) {
      return makeUsageLimits({ checkedAt: cached.checkedAt, windows: cached.windows });
    }

    // 2. Respect shared circuit breaker & exponential backoff
    const backoff = loadBackoff(barDir);
    if (backoff.hardPaused || nowMs / 1000 < backoff.nextAllowedEpoch) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: backoff.hardPaused
          ? "Antigravity quota sync paused (auth/ToS error). Refresh manually after resolving."
          : "Antigravity quota sync cooling down after a recent error.",
      });
    }

    // 3. Locate & run official unmodified `agy` CLI inside sandbox-exec
    const runner: AgyRunner | undefined =
      input.runAgy ??
      (() => {
        const bin = locateAgyBinary();
        return bin ? defaultRunSandboxed(bin) : undefined;
      })();
    if (!runner) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Install official Antigravity CLI (agy >= 1.5.1) to see Antigravity limits.",
      });
    }

    const lockPath = acquireLock(barDir, nowMs);
    if (!lockPath) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Another Antigravity usage sync is already in progress.",
      });
    }

    return yield* Effect.tryPromise({
      try: () => runOfficialAgyProbe(runner, barDir, lockPath, nowMs, checkedAt),
      catch: (err) => new AgyProbeError({ message: err instanceof Error ? err.message : String(err) }),
    });
  });

  const probe = read.pipe(
    Effect.timeout("35 seconds"),
    Effect.catch(() =>
      Effect.gen(function* () {
        return makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          reason: "probeFailed",
          message: "Could not read Antigravity limits via official agy CLI.",
        });
      }),
    ),
  );

  return {
    probe,
    clear: Effect.void,
  };
});

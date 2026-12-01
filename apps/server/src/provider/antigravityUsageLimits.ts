// Author / Agent: Claude Code (claude-sonnet-5-5)
// Quota only from `agy -p /usage` (no credentials or internal Google API), failing closed:
// an old CLI may send "/usage" to a model. It cannot name its account, so only a plain
// personal sign-in without instance environment is read, and raw output is never shown.

import * as NodeOS from "node:os";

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
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const failed = (reason: "unsupported" | "probeFailed", message: string) =>
      makeUnavailableUsageLimits({ checkedAt, reason, message });

    if (input.authMethod !== "oauth-personal" || input.hasInstanceEnvironment) {
      return failed(
        "unsupported",
        "Antigravity limits are shown only for the personal Google sign-in without instance environment variables.",
      );
    }
    const version = yield* run(["--version"]);
    if (sandboxed && version.code === SANDBOX_START_FAILED) {
      return failed("probeFailed", "Antigravity limits could not be read from the agy CLI.");
    }
    if (version.code !== 0 || !supportsAntigravityUsageCommand(version.stdout)) {
      return failed("unsupported", "Antigravity limits need the agy CLI 1.5.1 or newer.");
    }
    const result = yield* run(["-p", "/usage", "--output-format", "json"]);
    const now = yield* DateTime.now;
    const windows =
      result.code === 0
        ? antigravityUsageWindows(result.stdout, DateTime.toEpochMillis(now))
        : undefined;
    return windows && windows.length > 0
      ? makeUsageLimits({ checkedAt, windows })
      : failed("probeFailed", "Antigravity did not return usable quota information.");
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

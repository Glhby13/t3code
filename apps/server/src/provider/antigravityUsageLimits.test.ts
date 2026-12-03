import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs";
import * as os from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as path from "node:path";

import { makeAntigravityUsageProbe, type AgyRunner } from "./antigravityUsageLimits.ts";

const sampleCliJson = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  usage: { total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.91,
              reset_time: "2099-10-09T16:06:01Z",
            },
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.25,
              reset_time: "2099-10-12T19:41:43Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              disabled: true,
              remaining_fraction: 0,
            },
          ],
        },
      ],
    },
  },
});

function makeTempBarDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t3-agy-usage-test-"));
}

function readJsonFile(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

describe("makeAntigravityUsageProbe (policy-aligned agy usage CLI)", () => {
  it.live("reuses fresh shared ~/.agent-usage-bar/agy-cache.json without invoking agy", () =>
    Effect.gen(function* () {
      const barDir = makeTempBarDir();
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      try {
        fs.writeFileSync(
          path.join(barDir, "agy-cache.json"),
          JSON.stringify({
            updatedAt: nowIso,
            groups: [
              {
                name: "Gemini",
                buckets: [
                  {
                    id: "gemini-5h",
                    title: "5-Hour Limit",
                    windowKey: "5h",
                    usedPct: 12.5,
                    resetsAt: "2099-10-09T16:06:01Z",
                    disabled: false,
                  },
                ],
              },
            ],
          }),
        );
        let called = false;
        const runAgy: AgyRunner = async () => {
          called = true;
          return { stdout: "", stderr: "" };
        };
        const { probe } = yield* makeAntigravityUsageProbe({
          profileDirectory: barDir,
          authMethod: "oauth-personal",
          barDir,
          runAgy,
        });
        const res = yield* probe;
        expect(called).toBe(false);
        expect(res.unavailable).toBeUndefined();
        expect(res.windows).toHaveLength(1);
        expect(res.windows[0]?.id).toBe("gemini-5h");
        expect(res.windows[0]?.usedPercent).toBe(12.5);
      } finally {
        fs.rmSync(barDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("runs official agy usage --json and parses dynamic buckets while skipping disabled ones", () =>
    Effect.gen(function* () {
      const barDir = makeTempBarDir();
      const calls: Array<ReadonlyArray<string>> = [];
      const runAgy: AgyRunner = async (args) => {
        calls.push(args);
        if (args[0] === "--version") return { stdout: "1.5.22\n", stderr: "" };
        return { stdout: sampleCliJson, stderr: "" };
      };
      try {
        const { probe } = yield* makeAntigravityUsageProbe({
          profileDirectory: barDir,
          authMethod: "oauth-personal",
          barDir,
          runAgy,
        });
        const res = yield* probe;
        expect(calls).toEqual([["--version"], ["usage", "--json"]]);
        expect(res.unavailable).toBeUndefined();
        expect(res.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly"]);
        expect(res.windows[0]?.usedPercent).toBeCloseTo(9, 4);
        expect(res.windows[1]?.usedPercent).toBeCloseTo(75, 4);
      } finally {
        fs.rmSync(barDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("fails closed if agy ever returns non-zero num_turns or total_tokens", () =>
    Effect.gen(function* () {
      const barDir = makeTempBarDir();
      const runAgy: AgyRunner = async (args) => {
        if (args[0] === "--version") return { stdout: "1.5.22\n", stderr: "" };
        return {
          stdout: JSON.stringify({
            status: "SUCCESS",
            num_turns: 1,
            usage: { total_tokens: 42 },
            command: { name: "usage", data: { groups: [] } },
          }),
          stderr: "",
        };
      };
      try {
        const { probe } = yield* makeAntigravityUsageProbe({
          profileDirectory: barDir,
          authMethod: "oauth-personal",
          barDir,
          runAgy,
        });
        const res = yield* probe;
        expect(res.unavailable?.reason).toBe("probeFailed");
      } finally {
        fs.rmSync(barDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("hard-pauses auto-probes on 403/PERMISSION_DENIED via shared agy-backoff.json", () =>
    Effect.gen(function* () {
      const barDir = makeTempBarDir();
      let invocations = 0;
      const runAgy: AgyRunner = async (args) => {
        if (args[0] === "--version") return { stdout: "1.5.22\n", stderr: "" };
        invocations += 1;
        throw new Error("403 PERMISSION_DENIED");
      };
      try {
        const { probe } = yield* makeAntigravityUsageProbe({
          profileDirectory: barDir,
          authMethod: "oauth-personal",
          barDir,
          runAgy,
        });
        const first = yield* probe;
        expect(first.unavailable?.reason).toBe("probeFailed");
        expect(invocations).toBe(1);

        const backoff = readJsonFile(path.join(barDir, "agy-backoff.json"));
        expect(backoff.hardPaused).toBe(true);

        // Second call must be blocked by circuit breaker without calling agy
        const second = yield* probe;
        expect(second.unavailable?.reason).toBe("probeFailed");
        expect(invocations).toBe(1);
      } finally {
        fs.rmSync(barDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("returns unsupported for gemini-api-key authMethod without invoking agy", () =>
    Effect.gen(function* () {
      const barDir = makeTempBarDir();
      let called = false;
      try {
        const { probe } = yield* makeAntigravityUsageProbe({
          profileDirectory: barDir,
          authMethod: "gemini-api-key",
          barDir,
          runAgy: async () => {
            called = true;
            return { stdout: "", stderr: "" };
          },
        });
        const res = yield* probe;
        expect(called).toBe(false);
        expect(res.unavailable?.reason).toBe("unsupported");
      } finally {
        fs.rmSync(barDir, { recursive: true, force: true });
      }
    }),
  );
});

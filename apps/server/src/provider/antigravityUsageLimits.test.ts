// Author / Agent: Claude Code (claude-sonnet-5-5)
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  antigravityUsageWindows,
  makeAntigravityUsageProbe,
  supportsAntigravityUsageCommand,
} from "./antigravityUsageLimits.ts";

const NOW = Date.parse("2026-11-30T00:00:00Z");

const bucket = (id: string, window: string, extra: Record<string, unknown> = {}) => ({
  id,
  window,
  remaining_fraction: 0.25,
  reset_time: "2026-12-03T08:23:34Z",
  ...extra,
});
const buckets = () => [
  bucket("gemini-5h", "5h", { remaining_fraction: 1, reset_time: "2026-11-30T05:00:05Z" }),
  bucket("gemini-weekly", "weekly"),
  bucket("3p-5h", "5h", { disabled: true }),
  bucket("3p-weekly", "weekly", { remaining_fraction: 0 }),
];
const output = (list: unknown = buckets(), override: Record<string, unknown> = {}) =>
  JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: { name: "usage", data: { groups: [{ buckets: list }] } },
    ...override,
  });

describe("antigravity usage limits from the official CLI", () => {
  it("accepts only a CLI that treats /usage as a command", () => {
    assert.isTrue(supportsAntigravityUsageCommand("1.5.1\n"));
    assert.isTrue(supportsAntigravityUsageCommand("agy v2.0.0"));
    assert.isFalse(supportsAntigravityUsageCommand("1.5.0"));
    assert.isFalse(supportsAntigravityUsageCommand("1.4.9"));
    assert.isFalse(supportsAntigravityUsageCommand("latest 1.5.1"));
  });

  it("maps the known pools, skips disabled ones and drops a rolling reset", () => {
    const windows = antigravityUsageWindows(output(), NOW)!;
    assert.deepStrictEqual(
      windows.map((window) => [window.id, window.label, window.usedPercent]),
      [
        ["gemini-5h", "Gemini · 5-hour", 0],
        ["gemini-weekly", "Gemini · Weekly", 75],
        ["3p-weekly", "Claude & GPT (shared) · Weekly", 100],
      ],
    );
    assert.isUndefined(windows[0]!.resetsAt);
    assert.strictEqual(windows[1]!.resetsAt, "2026-12-03T08:23:34.000Z");
  });

  it("rejects any other shape, including an answer that reached a model", () => {
    const bad = [
      "not json",
      output(buckets(), { num_turns: 1 }),
      output(buckets(), { usage: { total_tokens: 12 } }),
      output(buckets(), { status: "ERROR" }),
      output(buckets().slice(1)),
      output([...buckets(), bucket("gemini-weekly", "weekly")]),
      output([...buckets().slice(1), bucket("gemini-5h", "weekly")]),
      output([...buckets().slice(1), bucket("gemini-5h", "5h", { remaining_fraction: 1.2 })]),
      output([...buckets().slice(1), bucket("gemini-5h", "5h", { reset_time: "tomorrow" })]),
    ];
    for (const stdout of bad) assert.isUndefined(antigravityUsageWindows(stdout, NOW), stdout);
  });

  it.layer(NodeServices.layer)("probe", (it) => {
    const fakeAgy = (version: string, stdout: string, beforeUsage = "") =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const binary = path.join(directory, "agy");
        yield* fs.writeFileString(path.join(directory, "usage.json"), stdout);
        yield* fs.writeFileString(
          binary,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\n` +
            `[ -n "$GEMINI_HOME" ] && exit 9\n${beforeUsage}cat "${directory}/usage.json"\n`,
        );
        yield* fs.chmod(binary, 0o700);
        return binary;
      });
    const read = (
      binaryPath: string,
      overrides: { authMethod?: "oauth-personal" | "gemini-api-key"; custom?: boolean } = {},
    ) =>
      makeAntigravityUsageProbe({
        binaryPath,
        authMethod: overrides.authMethod ?? "oauth-personal",
        environment: { PATH: "/usr/bin:/bin", GEMINI_HOME: "/nonexistent/t3-profile" },
        hasInstanceEnvironment: overrides.custom ?? false,
      }).pipe(Effect.flatMap((usage) => usage.probe));

    it.effect("reads the CLI sign-in without the T3 profile home", () =>
      Effect.gen(function* () {
        const limits = yield* read(yield* fakeAgy("1.5.20", output()));
        assert.isUndefined(limits.unavailable);
        assert.strictEqual(limits.windows.length, 3);
      }),
    );

    // `open --help` only prints help, so nothing opens even if the sandbox were missing.
    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
      "cannot launch a browser while reading usage on macOS",
      () =>
        Effect.gen(function* () {
          const binary = yield* fakeAgy(
            "1.5.20",
            output(),
            `/usr/bin/open --help >/dev/null 2>"$0.open"\n` +
              `grep -q "not permitted" "$0.open" || exit 7\n`,
          );
          const limits = yield* read(binary);
          assert.isUndefined(limits.unavailable);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
      "hides the MCP config so agy cannot start any server on macOS",
      () =>
        Effect.gen(function* () {
          const binary = yield* fakeAgy(
            "1.5.20",
            output(),
            `config="$(cd "$(dirname "$0")" && pwd -P)/mcp_config.json"\n` +
              `echo '{}' 2>/dev/null >"$config" && exit 7\n` +
              `cat "$config" 2>"$0.mcp" && exit 8\n` +
              `grep -q "not permitted" "$0.mcp" || exit 9\n`,
          );
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.writeFileString(path.join(path.dirname(binary), "mcp_config.json"), "{}");
          const limits = yield* read(binary);
          assert.isUndefined(limits.unavailable);
        }),
    );

    it.effect("fails closed without running /usage or leaking CLI output", () =>
      Effect.gen(function* () {
        const old = yield* read(yield* fakeAgy("1.4.5", output()));
        assert.strictEqual(old.unavailable?.reason, "unsupported");
        const noisy = yield* read(yield* fakeAgy("1.5.20", "secret-looking noise"));
        assert.strictEqual(noisy.unavailable?.reason, "probeFailed");
        assert.notInclude(noisy.unavailable?.message ?? "", "noise");
        const missing = yield* read("/nonexistent/agy");
        assert.strictEqual(missing.unavailable?.reason, "probeFailed");
      }),
    );

    it.effect("does not read for another kind of sign-in or a custom environment", () =>
      Effect.gen(function* () {
        const binary = yield* fakeAgy("1.5.20", output());
        for (const overrides of [{ authMethod: "gemini-api-key" as const }, { custom: true }]) {
          const limits = yield* read(binary, overrides);
          assert.strictEqual(limits.unavailable?.reason, "unsupported");
          assert.strictEqual(limits.windows.length, 0);
        }
      }),
    );
  });
});

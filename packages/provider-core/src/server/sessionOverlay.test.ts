// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import { chunkByBytes, readAcpSessionOverlay, readSessionOverlay } from "./sessionOverlay.ts";

const tmp = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "overlay-"));

describe("sessionOverlay", () => {
  it("returns null when the file is missing or empty", () => {
    const dir = tmp();
    const env = { T3CODE_SESSION_RULES_DIR: dir } as NodeJS.ProcessEnv;
    expect(readSessionOverlay("codex", env)).toBeNull();
    NodeFS.writeFileSync(NodePath.join(dir, "codex.md"), "  \n");
    expect(readSessionOverlay("codex", env)).toBeNull();
  });

  it("reads per-provider files with a stable hash", () => {
    const dir = tmp();
    const env = { T3CODE_SESSION_RULES_DIR: dir } as NodeJS.ProcessEnv;
    NodeFS.writeFileSync(NodePath.join(dir, "codex.md"), "aturan\n");
    NodeFS.writeFileSync(NodePath.join(dir, "claude.md"), "lain\n");
    const a = readSessionOverlay("codex", env);
    expect(a?.text).toBe("aturan");
    expect(a?.sha256).toBe(readSessionOverlay("codex", env)?.sha256);
    expect(a?.sha256).not.toBe(readSessionOverlay("claude", env)?.sha256);
  });

  it("chunks within the byte cap and round-trips", () => {
    const text = Array.from({ length: 300 }, (_, i) => `baris ${i} — ünï`).join("\n");
    const chunks = chunkByBytes(text, 4000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(4000);
    expect(chunks.join("\n")).toBe(text);
  });
});

describe("readAcpSessionOverlay", () => {
  it("injects only while a T3 Antigravity profile lacks the rule file", () => {
    const home = tmp();
    const dir = tmp();
    const env = { HOME: home, T3CODE_SESSION_RULES_DIR: dir } as NodeJS.ProcessEnv;
    NodeFS.writeFileSync(NodePath.join(dir, "antigravity.md"), "aturan\n");
    expect(readAcpSessionOverlay("antigravity", env)?.text).toBe("aturan");
    const config = NodePath.join(
      home,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "p1",
      "config",
    );
    NodeFS.mkdirSync(NodePath.join(config, "rules"), { recursive: true });
    expect(readAcpSessionOverlay("antigravity", env)?.text).toBe("aturan");
    NodeFS.writeFileSync(NodePath.join(config, "rules", "90-t3-only.md"), "aturan\n");
    expect(readAcpSessionOverlay("antigravity", env)).toBeNull();
  });

  it("respects explicit baseDir or T3CODE_HOME instead of HOME", () => {
    const home = tmp();
    const customBase = tmp();
    const rules = NodePath.join(customBase, "session-rules");
    NodeFS.mkdirSync(rules, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(rules, "antigravity.md"), "aturan-custom\n");

    const envHomeOnly = { HOME: home } as NodeJS.ProcessEnv;
    expect(readAcpSessionOverlay("antigravity", envHomeOnly, customBase)?.text).toBe(
      "aturan-custom",
    );

    const envWithT3Home = { HOME: home, T3CODE_HOME: customBase } as NodeJS.ProcessEnv;
    expect(readAcpSessionOverlay("antigravity", envWithT3Home)?.text).toBe("aturan-custom");

    const profileRules = NodePath.join(
      customBase,
      "userdata",
      "providers",
      "antigravity",
      "p2",
      "config",
      "rules",
    );
    NodeFS.mkdirSync(profileRules, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(profileRules, "90-t3-only.md"), "aturan-custom\n");
    expect(readAcpSessionOverlay("antigravity", envHomeOnly, customBase)).toBeNull();
    expect(readAcpSessionOverlay("antigravity", envWithT3Home)).toBeNull();
  });
});

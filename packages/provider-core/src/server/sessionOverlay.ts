// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Synchronous, best-effort file read and evidence line keep turn construction non-async.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** T3-only session rules live outside native provider config: <baseDir>/session-rules/<provider>.md (sourced from agent-settings). */
const T3_SESSION_RULES_DIR_ENV = "T3CODE_SESSION_RULES_DIR";
const T3_HOME_ENV = "T3CODE_HOME";

export interface SessionOverlay {
  readonly provider: string;
  readonly path: string;
  readonly text: string;
  readonly sha256: string;
  readonly bytes: number;
}

const t3BaseDir = (env: NodeJS.ProcessEnv, baseDir?: string): string =>
  baseDir?.trim() || env[T3_HOME_ENV]?.trim() || NodePath.join(env.HOME || NodeOS.homedir(), ".t3");

const rulesDir = (env: NodeJS.ProcessEnv, baseDir?: string): string =>
  env[T3_SESSION_RULES_DIR_ENV]?.trim() || NodePath.join(t3BaseDir(env, baseDir), "session-rules");

/** Returns null when the overlay is absent or empty, so a missing file never breaks a session. */
export function readSessionOverlay(
  provider: "claude" | "codex" | "antigravity",
  env: NodeJS.ProcessEnv = process.env,
  baseDir?: string,
): SessionOverlay | null {
  const path = NodePath.join(rulesDir(env, baseDir), `${provider}.md`);
  try {
    const text = NodeFS.readFileSync(path, "utf8").trim();
    if (text.length === 0) return null;
    return {
      provider,
      path,
      text,
      sha256: NodeCrypto.createHash("sha256").update(text).digest("hex"),
      bytes: Buffer.byteLength(text, "utf8"),
    };
  } catch {
    return null;
  }
}

/** True when every T3 Antigravity profile under baseDir already carries the T3-only rule file. */
function antigravityProfileRuleInstalled(env: NodeJS.ProcessEnv, baseDir?: string): boolean {
  const root = NodePath.join(t3BaseDir(env, baseDir), "userdata", "providers", "antigravity");
  try {
    const profiles = NodeFS.readdirSync(root).filter((name) =>
      NodeFS.existsSync(NodePath.join(root, name, "config")),
    );
    return (
      profiles.length > 0 &&
      profiles.every((name) =>
        NodeFS.existsSync(NodePath.join(root, name, "config", "rules", "90-t3-only.md")),
      )
    );
  } catch {
    return false;
  }
}

/** The overlay to inject into an ACP prompt, or null when the profile rule file delivers it. */
export function readAcpSessionOverlay(
  provider: "antigravity",
  env: NodeJS.ProcessEnv = process.env,
  baseDir?: string,
): SessionOverlay | null {
  return antigravityProfileRuleInstalled(env, baseDir)
    ? null
    : readSessionOverlay(provider, env, baseDir);
}

/** Split on line boundaries into chunks of at most maxBytes UTF-8 bytes. */
export function chunkByBytes(text: string, maxBytes: number): ReadonlyArray<string> {
  const chunks: Array<string> = [];
  let current = "";
  const push = () => {
    if (current.length > 0) chunks.push(current);
    current = "";
  };
  for (const rawLine of text.split("\n")) {
    // A single over-long line is cut by code point.
    const pieces: Array<string> = [];
    let line = rawLine;
    while (Buffer.byteLength(line, "utf8") > maxBytes) {
      let cut = line.slice(0, maxBytes);
      while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, -1);
      pieces.push(cut);
      line = line.slice(cut.length);
    }
    pieces.push(line);
    for (const piece of pieces) {
      const next = current.length === 0 ? piece : `${current}\n${piece}`;
      if (Buffer.byteLength(next, "utf8") > maxBytes) {
        push();
        current = piece;
      } else {
        current = next;
      }
    }
  }
  push();
  return chunks;
}

/** One non-sensitive evidence line per injection. Never logs rule content. */
export function recordSessionOverlayInjection(
  overlay: SessionOverlay,
  details: { readonly source: string; readonly threadId?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
  baseDir?: string,
): void {
  try {
    const dir = NodePath.join(t3BaseDir(env, baseDir), "userdata", "logs");
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.appendFileSync(
      NodePath.join(dir, "session-overlay.ndjson"),
      `${JSON.stringify({
        at: new Date().toISOString(),
        provider: overlay.provider,
        threadId: details.threadId ?? null,
        source: details.source,
        sha256: overlay.sha256,
        bytes: overlay.bytes,
        injected: true,
      })}\n`,
    );
  } catch {
    // Evidence logging must never fail a turn.
  }
}

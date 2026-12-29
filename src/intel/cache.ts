import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Cache {
  /** The stored value, or undefined when missing, unreadable, or older than maxAgeMs. */
  get(key: string, maxAgeMs?: number): unknown;
  set(key: string, value: unknown): void;
}

export const noCache: Cache = { get: () => undefined, set: () => {} };

/** One JSON file per key. Never throws: a broken cache only costs a re-fetch. */
export function diskCache(dir: string, now: () => Date): Cache {
  const file = (key: string) => join(dir, `${createHash("sha256").update(key).digest("hex")}.json`);
  return {
    get(key, maxAgeMs) {
      try {
        const entry = JSON.parse(readFileSync(file(key), "utf8")) as { savedAt?: unknown; value?: unknown };
        if (typeof entry.savedAt !== "number" || !("value" in entry)) return undefined;
        if (maxAgeMs !== undefined && now().getTime() - entry.savedAt > maxAgeMs) return undefined;
        return entry.value;
      } catch {
        return undefined;
      }
    },
    set(key, value) {
      try {
        mkdirSync(dir, { recursive: true });
        const target = file(key);
        const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
        writeFileSync(temp, JSON.stringify({ savedAt: now().getTime(), value }));
        renameSync(temp, target);
      } catch {
        // unwritable cache: carry on without it
      }
    },
  };
}

export function defaultCacheDir(env: Record<string, string | undefined>): string {
  if (env.SAFEHOP_CACHE_DIR) return env.SAFEHOP_CACHE_DIR;
  if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "safehop", "cache");
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "safehop");
  return join(homedir(), ".cache", "safehop");
}

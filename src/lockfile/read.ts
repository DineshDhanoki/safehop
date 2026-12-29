import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseNpmLock } from "./npm.js";
import { parsePnpmLock } from "./pnpm.js";
import { LockfileError, MAX_LOCKFILE_BYTES, type LockfileResult } from "./types.js";

const SUPPORTED = ["npm-shrinkwrap.json", "package-lock.json", "pnpm-lock.yaml"] as const;
const UNSUPPORTED = ["yarn.lock", "bun.lock", "bun.lockb"] as const;

/** Reads the project's lockfile: the one given, or the single supported lockfile in dir. */
export function readLockfile(dir: string, lockfile?: string): LockfileResult {
  let file: string;
  if (lockfile !== undefined) {
    file = resolve(lockfile);
    if (!(SUPPORTED as readonly string[]).includes(basename(file))) {
      throw new LockfileError(`${lockfile} is not a supported lockfile (use ${SUPPORTED.join(", ")})`);
    }
  } else {
    const found = SUPPORTED.filter((n) => existsSync(join(dir, n)));
    if (found.length > 1) throw new LockfileError(`found ${found.join(" and ")}: use --lockfile to pick one`);
    const only = found[0];
    if (only === undefined) {
      const other = UNSUPPORTED.find((n) => existsSync(join(dir, n)));
      if (other) throw new LockfileError(`${other} is not supported yet (npm and pnpm lockfiles are)`);
      throw new LockfileError(`no lockfile found in ${dir}`);
    }
    file = join(dir, only);
  }

  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new LockfileError(`cannot read ${file}`);
  }
  if (size > MAX_LOCKFILE_BYTES) throw new LockfileError(`${file} is larger than 50 MB`);
  const text = readFileSync(file, "utf8");
  return basename(file) === "pnpm-lock.yaml" ? parsePnpmLock(text, file) : parseNpmLock(text, file);
}

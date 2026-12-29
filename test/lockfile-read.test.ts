import { copyFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLockfile } from "../src/lockfile/read.js";

const dirs: string[] = [];
const project = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "safehop-lock-"));
  dirs.push(dir);
  for (const [name, from] of Object.entries(files)) {
    if (from === "") writeFileSync(join(dir, name), "");
    else copyFileSync(from, join(dir, name));
  }
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NPM = "test/lockfiles/npm/real-v3.json";
const PNPM = "test/lockfiles/pnpm/v9.yaml";

describe("readLockfile", () => {
  it("finds the single lockfile in a directory", () => {
    expect(readLockfile(project({ "pnpm-lock.yaml": PNPM })).kind).toBe("pnpm");
    expect(readLockfile(project({ "package-lock.json": NPM })).kind).toBe("npm");
    expect(readLockfile(project({ "npm-shrinkwrap.json": NPM })).file).toMatch(/npm-shrinkwrap\.json$/);
  });

  it("refuses two lockfiles and names them", () => {
    const dir = project({ "package-lock.json": NPM, "pnpm-lock.yaml": PNPM });
    expect(() => readLockfile(dir)).toThrow(/package-lock\.json and pnpm-lock\.yaml.*--lockfile/);
  });

  it("says yarn and bun are not supported yet", () => {
    expect(() => readLockfile(project({ "yarn.lock": "" }))).toThrow(/yarn\.lock is not supported yet/);
    expect(() => readLockfile(project({ "bun.lock": "" }))).toThrow(/bun\.lock is not supported yet/);
  });

  it("uses --lockfile when given", () => {
    const dir = project({ "package-lock.json": NPM, "pnpm-lock.yaml": PNPM });
    expect(readLockfile(dir, join(dir, "pnpm-lock.yaml")).kind).toBe("pnpm");
    const other = project({ "package-lock.json": NPM });
    expect(readLockfile("does-not-matter", join(other, "package-lock.json")).kind).toBe("npm");
  });

  it("refuses a lockfile it does not know by name", () => {
    expect(() => readLockfile(".", "package.json")).toThrow(/not a supported lockfile/);
  });

  it("refuses a lockfile over 50 MB", () => {
    const dir = project({ "package-lock.json": "" });
    truncateSync(join(dir, "package-lock.json"), 50 * 1024 * 1024 + 1);
    expect(() => readLockfile(dir)).toThrow(/larger than 50 MB/);
  });

  it("reports a missing lockfile", () => {
    expect(() => readLockfile(project({}))).toThrow(/no lockfile found/);
  });
});

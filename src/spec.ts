import semver from "semver";
import type { PackageSpec } from "./types.js";

// Classify as "registry" only on a positive match; everything else is something npm would
// fetch from git, a URL or the filesystem, which Safehop cannot vouch for.
const NAME = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const TAG = /^[a-z0-9][a-z0-9._-]*$/i;
// Same as npm-package-arg's file check, middle dot deliberately unescaped: npm treats
// "x.tar-gz" as a local tarball, so we must not send it to the registry as a name.
const TARBALL = /[.](?:tgz|tar.gz|tar)$/i;

/** True when npm would resolve this version string from the registry: a semver range or a plain dist-tag. */
export function isRegistryRange(range: string): boolean {
  if (TARBALL.test(range)) return false;
  return semver.validRange(range) !== null || TAG.test(range);
}

export function parseSpec(raw: string): PackageSpec {
  const at = raw.lastIndexOf("@");
  const name = at > 0 ? raw.slice(0, at) : raw;
  // A bare name, or "name@", is range "*" to npm (which still prefers the latest tag).
  const range = at > 0 && at < raw.length - 1 ? raw.slice(at + 1) : "*";

  if (!NAME.test(name) || TARBALL.test(name)) {
    return { kind: "unverifiable", raw, reason: "not an npm registry package name (git, URL, path or tarball)" };
  }
  if (!isRegistryRange(range)) {
    return { kind: "unverifiable", raw, reason: "version is not a semver range or dist-tag (alias, git or path)" };
  }
  return { kind: "registry", name, range };
}

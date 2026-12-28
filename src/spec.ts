import type { PackageSpec } from "./types.js";

export function parseSpec(raw: string): PackageSpec {
  if (raw.startsWith(".") || raw.startsWith("/")) {
    return { kind: "unverifiable", raw, reason: "local path, not from the npm registry" };
  }
  const at = raw.lastIndexOf("@");
  const name = at > 0 ? raw.slice(0, at) : raw;
  const range = at > 0 ? raw.slice(at + 1) : "latest";

  if (name.includes(":")) {
    return { kind: "unverifiable", raw, reason: "git, URL or file source, not from the npm registry" };
  }
  if (range.includes(":") || name.includes("@npm:")) {
    return { kind: "unverifiable", raw, reason: "alias or non-registry source" };
  }
  return { kind: "registry", name, range: range || "latest" };
}

export type PackageSpec =
  | { kind: "registry"; name: string; range: string }
  | { kind: "unverifiable"; raw: string; reason: string };

export interface PackumentVersion {
  name: string;
  version: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  _npmUser?: { name: string };
  deprecated?: string;
  engines?: { node?: string; npm?: string };
  dist?: { unpackedSize?: number; attestations?: unknown };
}

export interface Packument {
  name: string;
  "dist-tags": Record<string, string>;
  versions: Record<string, PackumentVersion>;
  /** ISO timestamps; also lists versions that were later unpublished. */
  time: Record<string, string>;
}

export type Level = "info" | "warn" | "block";

export type SignalId =
  | "not-found"
  | "unpublished"
  | "malware"
  | "advisory"
  | "young-version"
  | "new-package"
  | "new-install-script"
  | "provenance-dropped"
  | "publisher-change"
  | "new-dependency"
  | "size-jump"
  | "unverifiable"
  | "network";

export interface Signal {
  id: SignalId;
  level: Level;
  message: string;
}

export type Verdict = "ok" | "warn" | "block" | "unknown";

export interface CheckResult {
  input: string;
  name?: string;
  version?: string;
  previous?: string;
  verdict: Verdict;
  signals: Signal[];
}

export type FetchJson = (
  url: string,
  init?: { method?: string; body?: string },
) => Promise<{ status: number; body: unknown }>;

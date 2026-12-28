import { clean } from "../fixsafety/signals.js";

/**
 * What a shell command would install. A tokenizer, not a shell: anything it sees but cannot vouch
 * for goes into `concerns`, and the hook asks the human about those instead of staying silent.
 */
export interface ParsedCommand {
  specs: string[];
  concerns: string[];
}

const PMS = new Set(["npm", "pnpm", "yarn", "bun", "npx", "pnpx", "bunx"]);
const RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const WRAPPERS = new Set([
  "sudo", "doas", "env", "command", "builtin", "exec", "nohup", "nice", "eval", "xargs",
  "sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "pwsh", "powershell", "call", "start",
]);
/** Commands that only print or record text, so a package manager word in them installs nothing. */
const TEXT_ONLY = new Set(["echo", "printf", "git", "grep", "rg", "findstr", "cat", "type", "write-output", "write-host", "select-string", "man", "which", "where", "help"]);
const RESERVED = new Set(["if", "then", "do", "else", "elif", "while", "until", "!", "{", "}"]);
const NPM_INSTALL = new Set(["i", "install", "add", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall", "install-test", "it"]);

/** Flags whose value is the next token, for every package manager. */
const VALUE_FLAGS = new Set([
  "--prefix", "--cache", "--tag", "--omit", "--include", "--loglevel", "--install-strategy", "--before",
  "--cwd", "--dir", "-C", "--filter", "-F", "--workspace-dir", "--config", "--network-timeout",
  "--modules-folder", "--reporter", "--store-dir", "--virtual-store-dir", "--lockfile-dir",
]);
/** npm only: in pnpm, -w is the boolean --workspace-root. */
const NPM_VALUE_FLAGS = new Set(["-w", "--workspace"]);
const BOOLEAN_FLAGS = new Set([
  "--save", "--save-dev", "--save-exact", "--save-optional", "--save-peer", "--save-prod", "--save-bundle",
  "--global", "--force", "--yes", "--ignore-scripts", "--legacy-peer-deps", "--strict-peer-deps", "--dry-run",
  "--production", "--prod", "--dev", "--optional", "--exact", "--peer", "--frozen-lockfile", "--prefer-offline",
  "--offline", "--audit", "--fund", "--quiet", "--silent", "--verbose", "--workspace-root", "--recursive",
  "--ignore-workspace-root-check", "--package-lock-only", "--foreground-scripts", "--install-links", "--latest",
  "--tilde", "--caret", "--json", "--parseable", "--long", "--color", "--progress", "--include-workspace-root",
  "--ws", "--workspaces", "-s", "-d", "-l", "-r", "-T",
]);
const SHORT_BOOLEANS = /^-[DSEOPBgyfWwa]+$/;
const OFFICIAL_REGISTRY = "https://registry.npmjs.org";

const tool = (t: string) => (t.split(/[\\/]/).pop() ?? t).toLowerCase().replace(/\.(cmd|exe|ps1|bat)$/, "");
const official = (url: string) => url.replace(/\/+$/, "") === OFFICIAL_REGISTRY;

export function parseInstallCommand(cmd: string): ParsedCommand {
  const out: ParsedCommand = { specs: [], concerns: [] };
  const joined = cmd.replace(/\\\r?\n/g, " ").replace(/`\r?\n/g, " ");
  for (const segment of joined.split(/&&|\|\||\$\(|[;|&\n()`]/)) {
    const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^['"]+|['"]+$/g, "")).filter(Boolean);
    parseSegment(tokens, out, false);
  }
  out.concerns = [...new Set(out.concerns)];
  return out;
}

function parseSegment(tokens: string[], out: ParsedCommand, viaXargs: boolean): void {
  let i = 0;
  while (i < tokens.length && RESERVED.has(tokens[i] as string)) i++;
  for (; i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] as string); i++) envConcern(tokens[i] as string, out);
  const head = tokens[i];
  if (head === undefined) return;
  const name = tool(head);

  if (PMS.has(name)) return parsePm(name, tokens.slice(i + 1), out, viaXargs);
  if (WRAPPERS.has(name)) {
    const rest = tokens.slice(i + 1);
    const at = rest.findIndex((t) => PMS.has(tool(t)));
    if (at < 0) return;
    for (const t of rest.slice(0, at)) if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) envConcern(t, out);
    const xargs = viaXargs || name === "xargs" || rest.slice(0, at).some((t) => tool(t) === "xargs");
    return parseSegment(rest.slice(at), out, xargs);
  }
  if (TEXT_ONLY.has(name)) return;
  const pmAt = tokens.findIndex((t, k) => k > i && PMS.has(tool(t)));
  if (pmAt > 0 && pmAt < tokens.length - 1) {
    out.concerns.push(`"${clean(tokens.slice(i).join(" "))}" runs a package manager in a way Safehop cannot parse`);
  }
}

function envConcern(assignment: string, out: ParsedCommand): void {
  const eq = assignment.indexOf("=");
  const key = assignment.slice(0, eq);
  const value = assignment.slice(eq + 1);
  if (!/^(npm_config_|yarn_|bun_config_|corepack_)/i.test(key)) return;
  if (!/registry|userconfig|globalconfig/i.test(key)) return;
  if (/registry/i.test(key) && official(value)) return;
  out.concerns.push(`${clean(key)} points the install at "${clean(value)}", not ${OFFICIAL_REGISTRY}`);
}

interface FlagStep {
  consumed: number;
  possible?: string;
}

/** Handles one flag at tokens[i]; returns how many tokens it used. */
function flagStep(pm: string, tokens: string[], i: number, out: ParsedCommand, beforeSub: boolean): FlagStep {
  const t = tokens[i] as string;
  const next = tokens[i + 1];
  if (t === "--") return { consumed: 1 };
  const eq = t.indexOf("=");
  const flag = eq > 0 ? t.slice(0, eq) : t;
  if (flag === "--registry" || /^--@[^:]+:registry$/.test(flag) || flag === "--userconfig" || flag === "--globalconfig") {
    const value = eq > 0 ? t.slice(eq + 1) : (next ?? "");
    if (!(flag === "--registry" || flag.endsWith(":registry")) || !official(value)) {
      out.concerns.push(`${clean(flag)} points the install at "${clean(value)}", not ${OFFICIAL_REGISTRY}`);
    }
    return { consumed: eq > 0 ? 1 : 2 };
  }
  if (eq > 0) return { consumed: 1 };
  if (VALUE_FLAGS.has(t) || (pm === "npm" && NPM_VALUE_FLAGS.has(t))) return { consumed: 2 };
  if (BOOLEAN_FLAGS.has(t) || t.startsWith("--no-") || SHORT_BOOLEANS.test(t)) return { consumed: 1 };
  if (next === undefined || next.startsWith("-") || beforeSub) {
    if (beforeSub) out.concerns.push(`unrecognised flag ${clean(t)}`);
    return { consumed: 1 };
  }
  out.concerns.push(`unrecognised flag ${clean(t)}: checked "${clean(next)}" as a possible package`);
  return { consumed: 2, possible: next };
}

function parsePm(pm: string, rest: string[], out: ParsedCommand, viaXargs: boolean): void {
  if (RUNNERS.has(pm)) return void out.specs.push(...runner(pm, rest, out, false));
  let i = 0;
  while (i < rest.length && (rest[i] as string).startsWith("-")) i += flagStep(pm, rest, i, out, true).consumed;
  let sub = rest[i];
  let args = rest.slice(i + 1);
  if (sub === undefined) return;
  if (pm === "yarn" && sub === "global") [sub, args] = [args[0], args.slice(1)];
  else if (pm === "yarn" && sub === "workspace") [sub, args] = [args[1], args.slice(2)];
  if (sub === undefined) return;

  if (sub === "config") {
    if (args.includes("set") && args.some((t) => /registry|userconfig|globalconfig/i.test(t))) {
      out.concerns.push(`${pm} config changes the package registry settings`);
    }
    return;
  }
  const install =
    (pm === "npm" && NPM_INSTALL.has(sub)) ||
    (pm === "pnpm" && (sub === "add" || sub === "install" || sub === "i")) ||
    (pm === "yarn" && sub === "add") ||
    (pm === "bun" && (sub === "add" || sub === "a" || sub === "install" || sub === "i"));
  if (install) {
    const specs = positionals(pm, args, out);
    if (viaXargs && specs.length === 0) out.concerns.push(`${pm} ${clean(sub)} reads its packages from stdin (xargs), so Safehop cannot see them`);
    return void out.specs.push(...specs);
  }
  if ((pm === "npm" && (sub === "exec" || sub === "x"))) return void out.specs.push(...runner(pm, args, out, true));
  if (((pm === "pnpm" || pm === "yarn") && sub === "dlx") || (pm === "bun" && sub === "x")) return void out.specs.push(...runner(pm, args, out, false));
  if ((pm === "npm" && (sub === "init" || sub === "create")) || ((pm === "pnpm" || pm === "yarn" || pm === "bun") && sub === "create")) {
    const [initializer] = positionals(pm, args, out);
    if (initializer !== undefined) out.specs.push(createPackage(initializer));
  }
}

function positionals(pm: string, tokens: string[], out: ParsedCommand): string[] {
  const specs: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const t = tokens[i] as string;
    if (t.startsWith("-")) {
      const step = flagStep(pm, tokens, i, out, false);
      if (step.possible !== undefined) specs.push(step.possible);
      i += step.consumed;
    } else {
      specs.push(t);
      i++;
    }
  }
  return specs;
}

/**
 * npx-style runners take -p/--package, else the first positional (the rest are its arguments).
 * `npm exec` parses its own flags anywhere before `--`, so it keeps scanning for -p.
 */
function runner(pm: string, tokens: string[], out: ParsedCommand, npmExec: boolean): string[] {
  const named: string[] = [];
  let first: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t === "--") {
      if (first === undefined && tokens[i + 1] !== undefined) first = tokens[i + 1];
      break;
    }
    if (t === "-p" || t === "--package") {
      const v = tokens[++i];
      if (v !== undefined) named.push(v);
    } else if (t.startsWith("--package=")) {
      named.push(t.slice("--package=".length));
    } else if (t.startsWith("-")) {
      i += flagStep(pm, tokens, i, out, true).consumed - 1;
    } else if (first === undefined) {
      first = t;
      if (!npmExec) break;
    }
  }
  if (named.length) return named;
  return first === undefined ? [] : [first];
}

/** `npm init foo` runs create-foo; `@scope` runs @scope/create; `@scope/foo` runs @scope/create-foo. */
function createPackage(initializer: string): string {
  if (!initializer.startsWith("@")) return `create-${initializer}`;
  const at = initializer.indexOf("@", 1);
  const name = at > 0 ? initializer.slice(0, at) : initializer;
  const version = at > 0 ? initializer.slice(at) : "";
  const slash = name.indexOf("/");
  return slash < 0 ? `${name}/create${version}` : `${name.slice(0, slash)}/create-${name.slice(slash + 1)}${version}`;
}

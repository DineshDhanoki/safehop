import { clean } from "../fixsafety/signals.js";

/**
 * What a shell command would install. A tokenizer, not a shell, so it fails closed: anything that
 * mentions a package manager in a form it cannot fully account for goes into `concerns`, and the
 * hook asks the human about those instead of staying silent.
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
/** Commands that only print text, so a package manager word in their arguments installs nothing. */
const TEXT_ONLY = new Set(["echo", "printf", "grep", "rg", "findstr", "cat", "type", "write-output", "write-host", "select-string", "man", "which", "where", "help"]);
/** git subcommands that cannot run commands from their arguments. */
const GIT_TEXT_ONLY = new Set(["commit", "log", "show", "diff", "status", "add", "tag", "branch", "checkout", "switch", "stash", "blame", "restore", "reset", "mv", "rm"]);
const RESERVED = new Set(["if", "then", "do", "else", "elif", "while", "until", "!", "{", "}"]);
const ENV_SETTERS = new Set(["export", "declare", "typeset", "local", "readonly", "set"]);

const NPM_INSTALL = new Set([
  "i", "install", "add", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall",
  "install-test", "it", "update", "up", "upgrade", "udpate", "link", "ln",
]);
const INSTALL: Record<string, Set<string>> = {
  npm: NPM_INSTALL,
  pnpm: new Set(["add", "install", "i", "update", "up", "upgrade", "link", "ln"]),
  yarn: new Set(["add", "upgrade", "up"]),
  bun: new Set(["add", "a", "install", "i", "update"]),
};
const CREATE: Record<string, Set<string>> = {
  npm: new Set(["init", "create", "innit"]),
  pnpm: new Set(["create"]),
  yarn: new Set(["create"]),
  bun: new Set(["create", "c"]),
};
/** Subcommands that run scripts or inspect state; pnpm, yarn and bun run any other word as a script or bin. */
const KNOWN_SUBCOMMANDS = new Set([
  "run", "run-script", "rum", "urn", "test", "t", "tst", "start", "stop", "restart", "ls", "list", "la", "ll",
  "why", "explain", "audit", "outdated", "view", "info", "show", "v", "search", "s", "se", "find", "help",
  "version", "pack", "publish", "login", "logout", "whoami", "cache", "ci", "clean-install", "ic",
  "install-clean", "isntall-clean", "cit", "clean-install-test", "sit", "install-ci-test", "prune", "dedupe", "ddp", "rebuild", "rb", "doctor",
  "fund", "root", "bin", "prefix", "docs", "home", "repo", "bugs", "uninstall", "remove", "rm", "r", "un",
  "unlink", "completion", "owner", "access", "team", "token", "profile", "ping", "hook", "org", "star",
  "stars", "unstar", "deprecate", "dist-tag", "get", "edit", "explore", "query", "sbom", "shrinkwrap", "diff",
  "pkg", "licenses", "store", "env", "patch", "patch-commit", "import", "workspaces", "node",
  "adduser", "add-user", "unpublish", "help-search", "set-script", "issues", "author",
]);
/** Interpreters that run text piped into them. */
const INTERPRETERS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "pwsh", "powershell", "cmd", "iex", "invoke-expression",
  "node", "python", "python3", "perl", "ruby", "deno", "bun", "php", "lua", "busybox", "source", ".",
]);
/** Prefixes that pass a pipe through to the command after them. */
const PASS_THROUGH = new Set(["sudo", "doas", "env", "command", "exec", "nohup", "nice", "time", "stdbuf", "timeout"]);

/** Flags whose value is the next token, for every package manager. */
const VALUE_FLAGS = new Set([
  "--prefix", "--cache", "--tag", "--omit", "--include", "--loglevel", "--install-strategy", "--before",
  "--cwd", "--dir", "--filter", "--workspace-dir", "--config", "--network-timeout",
  "--modules-folder", "--reporter", "--store-dir", "--virtual-store-dir", "--lockfile-dir",
]);
/** Short flags mean different things per manager: pnpm -w is the boolean --workspace-root, yarn -C is --caret. */
const PM_VALUE_FLAGS: Record<string, Set<string>> = {
  npm: new Set(["-w", "--workspace", "-C"]),
  pnpm: new Set(["-C", "-F"]),
};
const PM_BOOLEAN_FLAGS: Record<string, Set<string>> = { yarn: new Set(["-C"]) };
const BOOLEAN_FLAGS = new Set([
  "--save", "--save-dev", "--save-exact", "--save-optional", "--save-peer", "--save-prod", "--save-bundle",
  "--global", "--force", "--yes", "--ignore-scripts", "--legacy-peer-deps", "--strict-peer-deps", "--dry-run",
  "--production", "--prod", "--dev", "--optional", "--exact", "--peer", "--frozen-lockfile", "--prefer-offline",
  "--offline", "--audit", "--fund", "--quiet", "--silent", "--verbose", "--workspace-root", "--recursive",
  "--ignore-workspace-root-check", "--package-lock-only", "--foreground-scripts", "--install-links", "--latest",
  "--tilde", "--caret", "--json", "--parseable", "--long", "--color", "--progress", "--include-workspace-root",
  "--ws", "--workspaces", "-s", "-d", "-l", "-r", "-T",
]);
const SHORT_BOOLEANS = /^-[DSEOPBgyfWwaARtvi]+$/;
const OFFICIAL_REGISTRY = "https://registry.npmjs.org";
const EXPANSION = /\$\(|`|\$\{|\$[A-Za-z_]|<\(|%[A-Za-z_][A-Za-z0-9_]*%/;
const CONFIG_VAR = /\b(npm_config_|yarn_|bun_config_|corepack_)[^\s=]*(registry|userconfig|globalconfig)[^\s=]*/i;
const CONFIG_FILE = /\.npmrc|\.yarnrc|bunfig\.toml/i;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Command separators: every `&` and `|` splits, so nothing can hide inside a redirection. */
const STRICT = { segments: /&&|\|\||\$\(|<\(|[;|&\n()`]/, parts: /&&|\|\||[;|&\n]/ };
/** For plain commands only: the `&` of `2>&1`/`&>log` and the `|` of `>|` belong to a redirection. */
const PLAIN = { segments: /&&|\|\||\$\(|<\(|[;\n()`]|(?<!>)\||(?<![<>])&(?!>)/, parts: /&&|\|\||[;\n]|(?<!>)\||(?<![<>])&(?!>)/ };
type Splitters = typeof STRICT;
/** Quotes and escapes (bash, PowerShell, cmd) can change what `>`, `&` and `#` mean. */
const QUOTED_OR_ESCAPED = /["'`\\^]|<#/;
/**
 * Shells split words only at space, tab and newline (CRLF is normalized first). Any other whitespace, a lone
 * carriage return (a line break to PowerShell) or an invisible character is suspect.
 */
const UNUSUAL_SPACE = /[^\S \t\n]|[\x00-\x08\x0e-\x1f\x7f-\x9f\u180e\u200b-\u200d\u2060]/g;
/** Substitutions run wherever they appear, even inside a redirection target. */
const SUBSTITUTION = /\$\(|`|\$\{|<\(|>\(/;
/** `$HOME/bin/tool`: a well-known path variable followed by a literal path names a fixed program. */
const VAR_PATH = /^\$([A-Za-z_][A-Za-z0-9_]*)(\/[^$`{}()\\/]+)+$/;
/** Commands that set a variable whose name they may compute, so the name cannot be seen in the text. */
const VAR_SETTERS = /(^|[\s;&|(){}])(export|declare|typeset|local|readonly|read|printf|eval|set|unset|source|\.|set-variable|new-variable|sv|nv|set-item|si|new-item|ni|clear-variable|remove-variable)(?=$|[\s;&|(){}=])|variable:/i;
/** Words with quotes and escapes kept inside them: `A="x y"`, `A=x\ y`, `'it''s'`. */
const QUOTED_WORD = /(?:\\.|`.|[^\s"'\\`]+|"(?:\\.|[^"\\])*"?|'[^']*'?)+/gs;
const PATH_VARS = new Set(["home", "pwd", "oldpwd", "tmpdir", "userprofile", "appdata", "localappdata", "xdg_config_home", "xdg_data_home", "xdg_cache_home"]);
/** Longer commands are not parsed at all, so parsing can never outlast the hook's deadline. */
export const MAX_COMMAND_CHARS = 100_000;
/** A redirection operator alone (its target is the next word) or with its target attached. Not `<<` or `<(`. */
const REDIRECT = /^(\d+|\*|&)?(>>?|>\||<)$/;
const REDIRECT_GLUED = /^(\d+|\*|&)?(>>?|>\||<)[^(<]/;

const tool = (t: string) => (t.split(/[\\/]/).pop() ?? t).toLowerCase().replace(/\.(cmd|exe|ps1|bat)$/, "");
const bareName = (spec: string) => (spec.startsWith("@") ? spec : (spec.split("@")[0] ?? spec));
const isPmOrWrapper = (t: string) => PMS.has(tool(bareName(t))) || WRAPPERS.has(tool(bareName(t)));
const official = (url: string) => url.replace(/\/+$/, "") === OFFICIAL_REGISTRY;
const rawWords = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const unquote = (t: string) => t.replace(/['"]/g, "");
/** Whitespace words with every quote removed, as the shell joins `n"p"m` into `npm`. */
const words = (s: string) => rawWords(s).map(unquote).filter(Boolean);
/** A word with shell escapes removed (`n\pm`, `np^m`), for spotting a disguised package-manager name. */
const squash = (t: string) => t.replace(/[\\^`]/g, "").toLowerCase();
/** A package manager name as a word, even glued to other characters (`!npm`, `="npm`), but not inside a path. */
const PM_WORD = /(?:^|[^\w.\-/\\])(?:npm|pnpm|yarn|bun|npx|pnpx|bunx)(?:\.cmd|\.exe)?(?=$|[\s"'`;|&)])/i;
const mentionsPm = (s: string) => words(s).some((t) => PMS.has(tool(t))) || PM_WORD.test(s);
const addSpecs = (out: ParsedCommand, specs: string[]) => {
  for (const s of specs) out.specs.push(s);
};

/**
 * Raw (still quoted) words with redirections and their targets removed: `> log`, `2>&1`, `2>/dev/null`
 * install nothing. A quoted or escaped `">"` never matches, so it stays an argument.
 */
function dropRedirects(raw: string[], out?: ParsedCommand): string[] {
  const kept: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i] as string;
    if (REDIRECT.test(t)) {
      if (i === raw.length - 1) out?.concerns.push(`ends with the redirection ${clean(t)} and no target, so Safehop cannot tell where the command stops`);
      i++;
    } else if (!REDIRECT_GLUED.test(t)) kept.push(t);
  }
  return kept;
}

const segmentWords = (segment: string, out: ParsedCommand) => dropRedirects(rawWords(segment), out).map(unquote).filter(Boolean);

/**
 * Removes `# comments`. Only called on commands with no quotes or escapes, so a `#` that starts a word
 * always starts a comment. A comment that mentions a package manager is kept, to be checked.
 */
function stripComments(cmd: string): string {
  return cmd
    .split("\n")
    .map((line) => {
      const m = /(^|[ \t])#/.exec(line);
      if (m === null) return line;
      const at = m.index + (m[1] as string).length;
      return mentionsPm(line.slice(at + 1)) ? line : line.slice(0, at);
    })
    .join("\n");
}

export function parseInstallCommand(cmd: string): ParsedCommand {
  if (cmd.length > MAX_COMMAND_CHARS) {
    return { specs: [], concerns: [`the command is too long to check (${cmd.length} characters)`] };
  }
  const text = cmd.replace(/\r\n/g, "\n");
  // Whether `\` or a backtick before a newline joins two lines depends on the shell (bash vs PowerShell), on an
  // escaped backslash before it, and on whether it ends a comment. Read it both ways and keep everything found.
  const joined = text.replace(/\\\n/g, "").replace(/`\n/g, "");
  const broken = text.replace(/\\\n/g, "\n").replace(/`\n/g, "\n");
  // Each shell's own rule, line by line: an odd run of `\` (bash) or backticks (PowerShell) continues the line,
  // an even run is literal and the newline ends it. Mixed lines defeat both all-or-nothing readings above.
  const bash = text.replace(/(\\+)\n/g, (m, run: string) => (run.length % 2 ? run.slice(1) : m));
  const powershell = text.replace(/(`+)\n/g, (m, run: string) => (run.length % 2 ? run.slice(1) : m));
  const results = [...new Set([joined, broken, bash, powershell])].map((r) => parseText(r, cmd));
  // A reading that keeps the other shell's continuation character leaves it as a word (`\`); no package has that name.
  const specs = results.flatMap((r) => r.specs).filter((spec) => !/^[\\`]+$/.test(spec));
  return { specs: [...new Set(specs)], concerns: [...new Set(results.flatMap((r) => r.concerns))] };
}

function parseText(joined: string, cmd: string): ParsedCommand {
  const out: ParsedCommand = { specs: [], concerns: [] };
  // Comment stripping and redirection-aware splitting only where no quote or escape can change an operator.
  const plain = !QUOTED_OR_ESCAPED.test(cmd);
  if (!plain && /&>|>&/.test(joined) && mentionsPm(joined)) {
    out.concerns.push("combines quoting or escapes with a &> or >& redirection, which Safehop cannot split reliably");
  }
  // Checked with the odd characters read as spaces: `npm<NEL>i evil` names npm to a shell that splits there.
  const spaced = joined.replace(UNUSUAL_SPACE, " ");
  if (spaced !== joined && mentionsPm(spaced)) {
    out.concerns.push("contains unusual whitespace or control characters, which shells and Safehop may split differently");
  }
  const text = plain ? stripComments(joined) : joined;
  const split = plain ? PLAIN : STRICT;
  commandWideConcerns(text, split, out);
  for (const segment of text.split(split.segments)) parseSegment(segmentWords(segment, out), out, false);
  out.concerns = [...new Set(out.concerns)];
  return out;
}

/** `$HOME/bin/tool`, as long as the command never mentions HOME other than to expand it (no `HOME=`, `export HOME`). */
function fixedPath(t: string, cmd: string): boolean {
  const name = VAR_PATH.exec(t)?.[1];
  if (name === undefined || !PATH_VARS.has(name.toLowerCase())) return false;
  // Quotes and escapes vanish before a shell reads a name: `export H"OME"=x` sets HOME.
  const plainText = cmd.replace(/["'\\`^]/g, "");
  if (VAR_SETTERS.test(plainText.replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, ""))) return false;
  const uses = new RegExp(`\\$\\{?${name}\\b`, "gi");
  return !new RegExp(`\\b${name}\\b`, "i").test(plainText.replace(uses, ""));
}

/** [name, value] of each assignment a segment makes: `A=1 cmd`, `export A=1`, PowerShell `$env:A = 1`. */
function assignedValues(toks: string[]): [string, string][] {
  const rest = toks.filter((t) => !RESERVED.has(t));
  const ps = /^\$env:([A-Za-z_][A-Za-z0-9_]*)(=.*)?$/i.exec(rest[0] ?? "");
  if (ps) {
    const value = ps[2] !== undefined ? ps[2].slice(1) : rest[1] === "=" ? (rest[2] ?? "") : (rest[1] ?? "").startsWith("=") ? (rest[1] as string).slice(1) : undefined;
    return value === undefined ? [] : [[`$env:${ps[1]}`, value]];
  }
  const start = rest[0] !== undefined && ENV_SETTERS.has(tool(rest[0])) ? 1 : 0;
  const out: [string, string][] = [];
  for (const t of rest.slice(start)) {
    if (!ASSIGNMENT.test(t)) break;
    const at = t.indexOf("=");
    out.push([t.slice(0, at), t.slice(at + 1)]);
  }
  return out;
}

/** Checks that need the raw text: expansion inside a package manager call, piping into a shell, config redirection. */
function commandWideConcerns(cmd: string, split: Splitters, out: ParsedCommand): void {
  for (const part of cmd.split(split.parts)) {
    if (mentionsPm(part) && (SUBSTITUTION.test(part) || EXPANSION.test(dropRedirects(rawWords(part)).join(" ")))) {
      out.concerns.push(`"${clean(part.trim())}" uses shell expansion, so Safehop cannot see what it installs`);
    }
    // Before splitting at parentheses: a non-install subcommand whose arguments mention a package manager.
    const toks = words(part);
    const h = toks.findIndex((t) => PMS.has(tool(t)));
    if (h >= 0 && !RUNNERS.has(tool(toks[h] as string))) {
      const pm = tool(toks[h] as string);
      const after = toks.slice(h + 1);
      const sub = after.find((t) => !t.startsWith("-"));
      const handled = sub !== undefined && (INSTALL[pm]?.has(sub) || CREATE[pm]?.has(sub) || ["exec", "x", "dlx"].includes(sub));
      if (!handled && mentionsPm(after.filter((t) => t !== sub).join(" "))) {
        out.concerns.push(`${pm} ${clean(sub ?? "")} is handed a package-manager command Safehop cannot follow`);
      }
    }
  }
  // A program named by a variable (`$PM i x`, `sudo -u root $PM i x`) could be any package manager.
  for (const segment of cmd.split(split.segments)) {
    const toks = words(segment).filter((t) => !(RESERVED.has(t) || ASSIGNMENT.test(t) || ENV_SETTERS.has(tool(t))));
    const head = toks[0];
    const wrapped = head !== undefined && (WRAPPERS.has(tool(head)) || PASS_THROUGH.has(tool(head)));
    const first = wrapped ? 1 : 0;
    const candidates = wrapped ? toks.slice(1) : toks.slice(0, 1);
    // `$env:X = 1` assigns in PowerShell; `& $env:X i evil` runs whatever $env:X names.
    const envAssignment = (k: number) => /^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(toks[first + k] as string) || (toks[first + k + 1] ?? "").startsWith("=");
    const named = candidates.find((t, k) => EXPANSION.test(t) && !fixedPath(t, cmd) && !(/^\$env:/i.test(t) && envAssignment(k)));
    if (named !== undefined) {
      out.concerns.push(`runs a command named by a variable (${clean(named)}), so Safehop cannot see which program it is`);
    }
    const assigned = assignedValues(segment.match(QUOTED_WORD) ?? []).find(([, value]) => mentionsPm(value.replace(/["']|\\(?=.)|`(?=.)/g, "")));
    if (assigned !== undefined) {
      out.concerns.push(`assigns ${clean(assigned[0])} a value that names a package manager, which a later command could run`);
    }
  }
  const unescaped = (s: string) => mentionsPm(s.replace(/[\\^`]/g, "")) || mentionsPm(s.replace(/[\\^`]/g, " "));
  if (/<</.test(cmd) && unescaped(cmd)) out.concerns.push("feeds a here-document or here-string, whose text Safehop cannot follow");
  if (mentionsPm(cmd)) {
    for (const stage of cmd.split(/(?<!\|)\|(?!\|)/).slice(1)) {
      const toks = words(stage.split(split.parts)[0] ?? "");
      const head = toks.find((t) => !(ASSIGNMENT.test(t) || t.startsWith("-") || /^\d+$/.test(t) || PASS_THROUGH.has(tool(t))));
      if (head !== undefined && INTERPRETERS.has(tool(head))) {
        out.concerns.push(`pipes text that mentions a package manager into ${clean(tool(head))}, a shell or interpreter`);
      }
    }
  }
  for (const t of words(cmd)) {
    if (!PMS.has(tool(t)) && PMS.has(squash(t))) out.concerns.push(`"${clean(t)}" looks like a disguised package-manager name`);
  }
  const configVar = CONFIG_VAR.exec(cmd);
  if (configVar) {
    const urls = cmd.match(/https?:\/\/[^\s"';]+/g) ?? [];
    if (/config/i.test(configVar[2] ?? "") || urls.length === 0 || urls.some((u) => !official(u))) {
      out.concerns.push(`sets ${clean(configVar[0])}, which can point installs away from ${OFFICIAL_REGISTRY}`);
    }
  }
  if (CONFIG_FILE.test(cmd)) out.concerns.push("touches package-manager config (.npmrc, .yarnrc or bunfig.toml), which can redirect installs");
}

function parseSegment(tokens: string[], out: ParsedCommand, viaXargs: boolean): void {
  let i = 0;
  while (i < tokens.length && RESERVED.has(tokens[i] as string)) i++;
  for (; i < tokens.length && ASSIGNMENT.test(tokens[i] as string); i++) envConcern(tokens[i] as string, out);
  const head = tokens[i];
  if (head === undefined) return;
  const name = tool(head);
  const rest = tokens.slice(i + 1);

  if (/^\$env:/i.test(head)) {
    const m = /^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/i.exec(tokens.slice(i).join(" "));
    if (m) envConcern(`${m[1]}=${(m[2] ?? "").replace(/^['"]+|['"]+$/g, "")}`, out);
    return;
  }
  if (ENV_SETTERS.has(name)) return rest.filter((t) => ASSIGNMENT.test(t)).forEach((t) => envConcern(t, out));
  if (name === "setx") return envConcern(`${rest[0] ?? ""}=${rest[1] ?? ""}`, out);
  if (PMS.has(name)) return parsePm(name, rest, out, viaXargs);
  if (WRAPPERS.has(name)) {
    const at = rest.findIndex((t) => PMS.has(tool(t)));
    if (at < 0) return;
    for (const t of rest.slice(0, at)) if (ASSIGNMENT.test(t)) envConcern(t, out);
    const xargs = viaXargs || name === "xargs" || rest.slice(0, at).some((t) => tool(t) === "xargs");
    return parseSegment(rest.slice(at), out, xargs);
  }
  if (TEXT_ONLY.has(name)) return;
  if (name === "git") {
    if (GIT_TEXT_ONLY.has(rest[0] ?? "")) return;
    if (/npm|pnpm|yarn|npx|bunx|\bbun\b/i.test(rest.join(" "))) {
      out.concerns.push(`"${clean(tokens.slice(i).join(" "))}" may run a package manager through git`);
    }
    return;
  }
  const pmAt = tokens.findIndex((t, k) => k > i && PMS.has(tool(t)));
  if ((pmAt > 0 && pmAt < tokens.length - 1) || PM_WORD.test(rest.join(" "))) {
    out.concerns.push(`"${clean(tokens.slice(i).join(" "))}" runs a package manager in a way Safehop cannot parse`);
  }
}

function envConcern(assignment: string, out: ParsedCommand): void {
  const eq = assignment.indexOf("=");
  const key = assignment.slice(0, eq);
  const value = assignment.slice(eq + 1);
  if (!CONFIG_VAR.test(key)) return;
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
  if (flag === "-c" || flag === "--call") {
    out.concerns.push(`${clean(flag)} runs a shell command string Safehop cannot fully see`);
    return { consumed: 1 };
  }
  const takesValue = VALUE_FLAGS.has(flag) || PM_VALUE_FLAGS[pm]?.has(flag) === true;
  const known = takesValue || BOOLEAN_FLAGS.has(flag) || PM_BOOLEAN_FLAGS[pm]?.has(flag) === true || flag.startsWith("--no-") || SHORT_BOOLEANS.test(flag);
  if (eq > 0) {
    if (!known) out.concerns.push(`unrecognised flag ${clean(flag)}`);
    return { consumed: 1 };
  }
  if (takesValue) return { consumed: 2 };
  if (known) return { consumed: 1 };
  if (next === undefined || next.startsWith("-") || beforeSub) {
    if (beforeSub) out.concerns.push(`unrecognised flag ${clean(t)}`);
    return { consumed: 1 };
  }
  out.concerns.push(`unrecognised flag ${clean(t)}: checked "${clean(next)}" as a possible package`);
  return { consumed: 2, possible: next };
}

function parsePm(pm: string, rest: string[], out: ParsedCommand, viaXargs: boolean): void {
  if (viaXargs) out.concerns.push(`${pm} is fed by xargs, so Safehop cannot see the packages it reads from stdin`);
  if (RUNNERS.has(pm)) return runner(pm, rest, out, false, []);

  const named: string[] = [];
  let i = 0;
  while (i < rest.length && (rest[i] as string).startsWith("-")) {
    const t = rest[i] as string;
    if (t === "--package") {
      if (rest[i + 1] !== undefined) named.push(rest[i + 1] as string);
      i += 2;
    } else if (t.startsWith("--package=") || t.startsWith("-p=")) {
      named.push(t.slice(t.indexOf("=") + 1));
      i++;
    } else {
      i += flagStep(pm, rest, i, out, true).consumed;
    }
  }
  let sub = rest[i];
  let args = rest.slice(i + 1);
  if (pm === "yarn" && sub === "global") [sub, args] = [args[0], args.slice(1)];
  else if (pm === "yarn" && sub === "workspace") [sub, args] = [args[1], args.slice(2)];
  if (sub === undefined) return;
  const runs = (pm === "npm" && (sub === "exec" || sub === "x")) || ((pm === "pnpm" || pm === "yarn") && sub === "dlx") || (pm === "bun" && sub === "x");
  if (named.length && !runs) {
    out.concerns.push(`--package given to ${pm} ${clean(sub)}, where Safehop does not know its effect`);
    addSpecs(out, named);
  }
  if (pm === "yarn" && sub === "workspaces" && args[0] === "foreach") return parsePm(pm, args.slice(1), out, false);

  if ((pm === "npm" && (sub === "config" || sub === "c")) || (pm !== "npm" && sub === "config") || (pm === "npm" && sub === "set")) {
    const setArgs = sub === "set" ? ["set", ...args] : args;
    if (setArgs.includes("set") && setArgs.some((t) => /registry|userconfig|globalconfig/i.test(t))) {
      out.concerns.push(`${pm} config changes the package registry settings`);
    }
    return;
  }
  if (INSTALL[pm]?.has(sub)) return addSpecs(out, positionals(pm, args, out));
  if (pm === "npm" && (sub === "exec" || sub === "x")) return runner(pm, args, out, true, named);
  if (((pm === "pnpm" || pm === "yarn") && sub === "dlx") || (pm === "bun" && sub === "x")) return runner(pm, args, out, false, named);
  if ((pm === "pnpm" || pm === "yarn") && sub === "exec") return parseSegment(args, out, false);
  if (CREATE[pm]?.has(sub)) {
    // Words after `--` are the initializer's own arguments (`npm create vite app -- --template react`).
    const end = args.indexOf("--");
    let [initializer] = positionals(pm, end < 0 ? args : args.slice(0, end), out);
    if (initializer === undefined && end >= 0) initializer = args[end + 1];
    if (initializer !== undefined) out.specs.push(createPackage(initializer));
    return;
  }
  if (isPmOrWrapper(sub)) return parseSegment([sub, ...args], out, false);
  if (sub === "pkg" && args.includes("set") && args.some((t) => /dependencies|overrides|resolutions/i.test(t))) {
    out.concerns.push(`${pm} pkg set edits dependencies or overrides, and Safehop does not check what a later bare install reads from package.json`);
  }
  if (!KNOWN_SUBCOMMANDS.has(sub) && args.some((t) => !t.startsWith("-"))) {
    out.concerns.push(`${pm} ${clean(sub)} is not a subcommand Safehop knows; ${pm} may run it as a script or binary`);
  }
  if (mentionsPm(args.join(" "))) {
    out.concerns.push(`${pm} ${clean(sub)} is handed a package-manager command Safehop cannot follow`);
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
 * `npm exec` parses its own flags anywhere before `--`, so it keeps scanning for -p. When the command
 * run is itself a package manager or wrapper (`npx npm i x`), its arguments are parsed too.
 */
function runner(pm: string, tokens: string[], out: ParsedCommand, npmExec: boolean, preNamed: string[]): void {
  const named = [...preNamed];
  let first: number | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (t === "--") {
      if (first === undefined && tokens[i + 1] !== undefined) first = i + 1;
      break;
    }
    if (t === "-p" || t === "--package") {
      const v = tokens[++i];
      if (v !== undefined) named.push(v);
    } else if (t.startsWith("--package=") || t.startsWith("-p=")) {
      named.push(t.slice(t.indexOf("=") + 1));
    } else if (t.startsWith("-")) {
      i += flagStep(pm, tokens, i, out, true).consumed - 1;
    } else if (first === undefined) {
      first = i;
      if (!npmExec) break;
    }
  }
  const command = first === undefined ? undefined : (tokens[first] as string);
  addSpecs(out, named.length ? named : command === undefined ? [] : [command]);
  if (command !== undefined && isPmOrWrapper(command)) {
    parseSegment([bareName(command), ...tokens.slice((first as number) + 1)], out, false);
  } else if (command !== undefined && mentionsPm(tokens.slice((first as number) + 1).join(" "))) {
    out.concerns.push(`${clean(command)} is handed a package-manager command Safehop cannot follow`);
  }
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

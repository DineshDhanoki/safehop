#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkPackage, UsageError, type CheckDeps } from "./fixsafety/check.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runClaudeHook } from "./hook/claude.js";
import { createServer } from "./mcp/server.js";
import { realFetchJson, replayFetchJson } from "./intel/http.js";
import { toJson, toTerminal, worstVerdict } from "./report/format.js";

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  readStdin?: () => Promise<string>;
}

type Env = Record<string, string | undefined>;

const USAGE = `usage:
  safehop check <package[@version]>... [--json] [--strict]
  safehop hook claude      (Claude Code PreToolUse hook, reads JSON on stdin)
  safehop mcp              (MCP server on stdio)
exit codes: 0 ok/warn, 1 block (or warn with --strict), 2 unknown or usage error
`;

export function depsFromEnv(env: Env): CheckDeps {
  const now = env.SAFEHOP_NOW ? new Date(env.SAFEHOP_NOW) : new Date();
  if (Number.isNaN(now.getTime())) throw new UsageError("SAFEHOP_NOW is not a valid date");
  return { fetchJson: env.SAFEHOP_FIXTURES ? replayFetchJson(env.SAFEHOP_FIXTURES) : realFetchJson, now };
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const stdio: Io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), readStdin: readProcessStdin };

export async function main(argv: string[], env: Env, io: Io = stdio): Promise<number> {
  try {
    const [command, ...rest] = argv;
    if (command === "check") return await check(rest, env, io);
    if (command === "mcp" && rest.length === 0) {
      const server = createServer(depsFromEnv(env));
      const closed = new Promise<void>((resolve) => {
        server.server.onclose = resolve;
      });
      await server.connect(new StdioServerTransport());
      await closed;
      return 0;
    }
    if (command === "hook" && rest[0] === "claude" && rest.length === 1) {
      const deps = depsFromEnv(env);
      const { stdout, exitCode } = await runClaudeHook(await (io.readStdin ?? readProcessStdin)(), deps);
      io.out(stdout);
      return exitCode;
    }
    io.err(USAGE);
    return 2;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.err(`safehop: ${e.message}\n`);
    return 2;
  }
}

async function check(args: string[], env: Env, io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" }, strict: { type: "boolean" } },
  });
  if (positionals.length === 0) {
    io.err(USAGE);
    return 2;
  }
  const deps = depsFromEnv(env);
  const results = [];
  for (const spec of positionals) results.push(await checkPackage(spec, deps));

  const color = !env.NO_COLOR && process.stdout.isTTY === true && io === stdio;
  io.out(values.json ? toJson(results) : toTerminal(results, color));

  const worst = worstVerdict(results);
  if (worst === "unknown") return 2;
  if (worst === "block" || (worst === "warn" && values.strict)) return 1;
  return 0;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main(process.argv.slice(2), process.env).then((code) => process.exit(code));
}

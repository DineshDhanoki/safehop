import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkSpec, type CheckDeps } from "../fixsafety/check.js";
import { summaryLine, toJson } from "../report/format.js";
import type { CheckResult } from "../types.js";

const GUIDANCE = "Call before installing any npm package. Do not install if verdict is block; ask the user if warn or unknown.";
/** npm caps package names at 214 characters; versions and ranges get the same room. */
const NAME = z.string().min(1).max(214);
const VERSION = z.string().min(1).max(214);
const MAX_PACKAGES = 50;

function report(results: CheckResult[]) {
  return { content: [{ type: "text" as const, text: `${summaryLine(results)}\n${toJson(results)}` }] };
}

export function createServer(deps: CheckDeps): McpServer {
  const server = new McpServer({ name: "safehop", version: "0.1.0" });

  server.registerTool(
    "check_package",
    {
      title: "Check an npm package before installing",
      description: `${GUIDANCE} Checks one package (optionally a version or range) for malware, advisories, and account-takeover signs such as dropped provenance, a new publisher or a new install script.`,
      inputSchema: { name: NAME, version: VERSION.optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ name, version }) => report([await checkSpec(version ? `${name}@${version}` : name, deps)]),
  );

  server.registerTool(
    "check_install_plan",
    {
      title: "Check every package an install would add",
      description: `${GUIDANCE} Checks a list of package specs such as "axios@1.7.2"; the first line gives the worst verdict.`,
      inputSchema: { packages: z.array(NAME).min(1).max(MAX_PACKAGES) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ packages }) => report(await Promise.all(packages.map((p) => checkSpec(p, deps)))),
  );

  return server;
}

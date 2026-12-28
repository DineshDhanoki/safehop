import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const env = { ...process.env, SAFEHOP_FIXTURES: "fixtures", SAFEHOP_NOW: "2026-12-28T12:00:00Z", NO_COLOR: "1" };
const bin = (args: string[], input = "") =>
  spawnSync(process.execPath, ["--import", "tsx", "src/bin.ts", ...args], { input, env, encoding: "utf8", timeout: 30_000 });

describe("bin entry", () => {
  it("always runs main and prints the hook decision", () => {
    const r = bin(["hook", "claude"], JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm i safehop-demo-axioslike" } }));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  }, 30_000);

  it("exits 2, not the block code, on an unknown check flag", () => {
    const r = bin(["check", "--nope", "left-pad"]);
    expect(r.status).toBe(2);
  }, 30_000);
});

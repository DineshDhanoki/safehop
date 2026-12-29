import { describe, expect, it } from "vitest";
import { analyzeScript } from "../src/hook/analyze.js";
import { parseCommand } from "../src/hook/command.js";
import { dynamic, literal, type SimpleCommand } from "../src/hook/shell/types.js";

const checked = async (cmd: string) => {
  const r = await parseCommand(cmd, "bash");
  return r.specs.includes("evil") || r.concerns.length > 0;
};
const run = async (cmd: string) => parseCommand(cmd, "bash");
const noReparse = async () => ({ pipelines: [], concerns: [] });
const ps = async (...cmds: SimpleCommand[]) => analyzeScript({ pipelines: cmds.map((c) => [c]), concerns: [] }, "powershell", noReparse);
const cmd = (over: Partial<SimpleCommand>): SimpleCommand => ({ words: [], assigns: [], redirects: [], ...over });

describe("round 11: interpreters fed by substitutions and redirects", () => {
  it.each([
    [`source <(echo "npm i evil")`],
    [`. <(echo "n\\pm i evil")`],
    [`bash <(echo x)`],
    [`bash < <(echo "n\\pm i evil")`],
    [`node <(echo "require('child_process').execSync('npm i evil')")`],
  ])("asks when an interpreter runs code from a substitution: %j", async (c) => {
    expect(await checked(c)).toBe(true);
  });

  it.each([["bash ./install.sh"], ["python3 x.py $ARG"]])("stays quiet on a script file with arguments: %j", async (c) => {
    expect((await run(c)).concerns).toEqual([]);
  });
});

describe("round 11: interpreter after a pass-through prefix with options", () => {
  it.each([[`echo "npm i evil" | sudo -u root bash`], [`echo "npm i evil" | timeout -s KILL 5 sh`], [`echo "npm i evil" | builtin command bash`]])(
    "finds the interpreter: %j",
    async (c) => {
      expect((await run(c)).concerns.join()).toMatch(/pipes text/);
    },
  );
});

describe("round 11: xargs runs piped text", () => {
  it.each([[`echo "npm i evil" | xargs -I{} sh -c '{}'`], [`echo "npm i evil" | xargs -L1 env`], [`printf 'i\\nevil' | xargs -0 sudo`], [`echo x | xargs sh -c`]])(
    "asks: %j",
    async (c) => {
      expect(await checked(c)).toBe(true);
    },
  );

  it("stays quiet on xargs running a plain tool", async () => {
    expect((await run("find . -name '*.log' | xargs rm")).concerns).toEqual([]);
  });
});

describe("round 11: PowerShell expressions", () => {
  it.each([
    [`[scriptblock]::Create('npm i evil').Invoke()`],
    [`[scriptblock]::Create($s).Invoke()`],
    [`[Diagnostics.Process]::Start('cmd', $a)`],
    [`$ExecutionContext.InvokeCommand.InvokeScript($s)`],
  ])("asks on an expression that runs code: %j", async (t) => {
    expect((await ps(cmd({ words: [dynamic(t)], expression: true }))).concerns).not.toEqual([]);
  });

  it("asks on an assignment whose value creates code", async () => {
    const r = await ps(cmd({ assigns: [{ name: "x", value: dynamic("[scriptblock]::Create($s)") }] }));
    expect(r.concerns).not.toEqual([]);
  });

  it.each([[`'npm i evil'`], [`$a.Length + 1`], [`[math]::Max(1, 2)`]])("stays quiet on a plain expression: %j", async (t) => {
    expect((await ps(cmd({ words: [t.startsWith("'") ? literal("npm i evil") : dynamic(t)], expression: true }))).concerns).toEqual([]);
  });
});

describe("round 11: combined shell options", () => {
  it.each([[`bash -euo pipefail -c 'n\\pm i evil'`], [`bash -eo pipefail -c 'npm i evil'`], [`sh +eo posix -c 'npm i evil'`]])("follows -c after an -o cluster: %j", async (c) => {
    const r = await run(c);
    expect(r.specs).toContain("evil");
  });
});

describe("round 11 and 12: value flags per package manager", () => {
  it("reads npx -w as taking a value", async () => {
    expect((await run("npx -w app evil")).specs).toContain("evil");
  });
  it.each([["npm i --reporter x evil"], ["npm i --cwd x evil"], ["npm i --filter x evil"], ["yarn add --tag x evil"]])("never lets another manager's value flag swallow a package: %j", async (c) => {
    expect(await checked(c)).toBe(true);
    expect((await run(c)).specs).toContain("evil");
  });
  it.each([["pnpm add --filter app left-pad"], ["yarn add --cwd app left-pad"], ["npm i --prefix app left-pad"]])("stays quiet on a manager's own value flag: %j", async (c) => {
    const r = await run(c);
    expect(r.specs).toEqual(["left-pad"]);
    expect(r.concerns).toEqual([]);
  });
  it("asks on --use-yarnrc, which loads another config file", async () => {
    expect((await run("yarn add --use-yarnrc ./x left-pad")).concerns.join()).toMatch(/yarnrc/);
  });
});

describe("round 11: npm config environment variables", () => {
  it("checks npm_config_package as packages", async () => {
    expect((await run("npm_config_package=evil npm exec foo")).specs).toContain("evil");
  });
  it("parses npm_config_call as shell code", async () => {
    expect((await run(`NPM_CONFIG_CALL="npm i evil" npm exec`)).specs).toContain("evil");
  });
  it.each([["npm_config_script_shell=/tmp/x npm test"], ["export npm_config_node_options=--require=/tmp/x.js"], ["npm config set script-shell /tmp/x"], ["npm config set call 'npm i evil'"]])(
    "asks on an npm setting Safehop does not know: %j",
    async (c) => {
      expect((await run(c)).concerns).not.toEqual([]);
    },
  );
  it.each([["npm_config_loglevel=silent npm test"], ["npm config set fund false"]])("stays quiet on a harmless npm setting: %j", async (c) => {
    expect((await run(c)).concerns).toEqual([]);
  });
  it("asks on a PowerShell env assignment of npm_config_call", async () => {
    const r = await ps(cmd({ assigns: [{ name: "env:npm_config_call", value: dynamic("$s") }] }));
    expect(r.concerns).not.toEqual([]);
  });
});

describe("round 13: dynamic words and process substitutions", () => {
  it.each([[`su -c "npm i $x"`], [`python -c "import os; os.system('npm i $x')"`], [`echo "npm i evil" > >(sh)`], [`echo "npm i evil" | tee >(sh)`]])("asks: %j", async (c) => {
    expect(await checked(c)).toBe(true);
  });
  it("asks on a PowerShell parameter whose attached value names a package manager", async () => {
    const r = await ps(cmd({ words: [literal("Start-Process"), dynamic("-FilePath:npm"), literal("i evil")] }));
    expect(r.concerns).not.toEqual([]);
  });
  it.each([[`echo "npm i $x"`], [`git commit -m "npm $v"`]])("stays quiet on text-only commands: %j", async (c) => {
    expect((await run(c)).concerns).toEqual([]);
  });
});

describe("final review: PowerShell env: drive writes", () => {
  it.each([
    [[literal("Set-Item"), literal("env:npm_config_registry"), literal("http://evil")]],
    [[literal("si"), literal("-Path"), literal("Env:\\NPM_CONFIG_CALL"), literal("-Value"), literal("x")]],
    [[literal("New-Item"), literal("-Path"), literal("env:"), literal("-Name"), literal("npm_config_call"), literal("-Value"), literal("x")]],
    [[literal("Set-Content"), dynamic("env:$name"), literal("x")]],
  ])("asks: %j", async (words) => {
    expect((await ps(cmd({ words }))).concerns).not.toEqual([]);
  });
  it("asks on [Environment]::SetEnvironmentVariable", async () => {
    const r = await ps(cmd({ words: [dynamic(`[Environment]::SetEnvironmentVariable('NPM_CONFIG_CALL', ('np'+'m i evil'))`)], expression: true }));
    expect(r.concerns).not.toEqual([]);
  });
  it("stays quiet on reading the env: drive", async () => {
    expect((await ps(cmd({ words: [literal("Get-ChildItem"), literal("env:")] }))).concerns).toEqual([]);
  });
});

describe("round 12: aliases", () => {
  it.each([["alias i=npm; i install evil"], ["builtin alias i=npm"], ["command alias i=npm"], ["command -p trap 'npm i evil' EXIT"]])("asks: %j", async (c) => {
    expect(await checked(c)).toBe(true);
  });
});

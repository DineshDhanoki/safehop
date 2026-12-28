import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findPowerShell, parsePowerShell } from "../src/hook/shell/powershell.js";

// Renders each command; assignment-only and expression elements are left out to keep cases readable.
const cmds = async (c: string) =>
  (await parsePowerShell(c)).pipelines
    .flat()
    .filter((s) => s.words.length > 0 && !s.expression)
    .map((s) => (s.invocation ? `${s.invocation} ` : "") + s.words.map((w) => (w.kind === "literal" ? w.value : `<${w.text}>`)).join(" "));

describe.skipIf(!findPowerShell()).concurrent("parsePowerShell with PowerShell", () => {
  it.each([
    ["npm i left-pad; & $env:PM i evil", ["npm i left-pad", "& <$env:PM> i evil"]],
    ["Write-Output foo``\nnpm `\ni evil", ["Write-Output foo`", "npm i evil"]],
    ["npm i left-pad # x `\nnpm i evil", ["npm i left-pad", "npm i evil"]],
    ["$a = 'np'+'m'; & $a i evil", ["& <$a> i evil"]],
    ["Start-Process npm -ArgumentList 'i evil'", ["Start-Process npm -ArgumentList i evil"]],
    ["n`pm i \"evil\"", ["npm i evil"]],
    ["npm i x | Out-File log.txt", ["npm i x", "Out-File log.txt"]],
  ])("reads %j as PowerShell does", async (c, expected) => {
    expect(await cmds(c)).toEqual(expected);
  });

  it("keeps $env: assignments", async () => {
    expect((await parsePowerShell("$env:PM = 'pnpm'")).pipelines.flat()[0]?.assigns).toEqual([
      { name: "env:PM", value: { kind: "literal", value: "pnpm" } },
    ]);
  });

  it("marks expression pipeline elements", async () => {
    const [p] = (await parsePowerShell("'npm i evil' | iex")).pipelines;
    expect(p?.map((s) => !!s.expression)).toEqual([true, false]);
  });

  it("never runs the command", async () => {
    const marker = join(tmpdir(), `safehop-${process.pid}-ran`);
    const script = await parsePowerShell(`New-Item -ItemType File '${marker}'; exit 3`);
    expect(script.concerns).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("round-trips non-ASCII text", async () => {
    expect(await cmds("npm i 日本語 'é'")).toEqual(["npm i 日本語 é"]);
  });

  it("asks on parse errors", async () => {
    expect((await parsePowerShell("npm i 'x")).concerns.join()).toMatch(/could not parse/);
  });

  it("asks and ends the process on timeout", async () => {
    let pid: number | undefined;
    const script = await parsePowerShell("npm i x", { timeoutMs: 1, onSpawn: (p) => (pid = p) });
    expect(script.concerns.join()).toMatch(/timed out/);
    expect(pid).toBeTypeOf("number");
    expect(() => process.kill(pid as number, 0)).toThrow();
  });
});

describe("parsePowerShell without PowerShell", () => {
  it("asks when PowerShell is missing", async () => {
    const script = await parsePowerShell("npm i x", { exe: join(tmpdir(), "nope", "pwsh.exe") });
    expect(script.pipelines).toEqual([]);
    expect(script.concerns.join()).toMatch(/could not run PowerShell/);
  });
});

describe("findPowerShell", () => {
  const dir = mkdtempSync(join(tmpdir(), "safehop-ps-"));
  const exe = (name: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    const file = join(dir, name, process.platform === "win32" ? "pwsh.exe" : "pwsh");
    writeFileSync(file, "", { mode: 0o755 });
    return join(dir, name);
  };

  it("finds pwsh on PATH", () => {
    const bin = exe("a");
    expect(findPowerShell({ PATH: bin, PATHEXT: ".COM;.EXE;.BAT" })).toBe(join(bin, process.platform === "win32" ? "pwsh.exe" : "pwsh"));
  });

  it("ignores relative PATH entries", () => {
    exe("b");
    expect(findPowerShell({ PATH: ["b", "", "."].join(process.platform === "win32" ? ";" : ":"), PATHEXT: ".EXE" })).toBeUndefined();
  });
});

describe("parsePowerShell, review fixes", () => {
  const nope = join(tmpdir(), "nope", "pwsh.exe");
  it.each([
    "using module \\\\evil\\share\\x.psm1; npm i x",
    "u`sing assembly C:\\x.dll",
    "# hi\nUSING  <# c #> module ./m.psm1",
    "configuration Foo { Import-DscResource -ModuleName x }",
  ])("refuses to parse %j, which PowerShell acts on while parsing", async (c) => {
    const script = await parsePowerShell(c, { exe: nope });
    expect(script.pipelines).toEqual([]);
    expect(script.concerns.join()).toMatch(/while parsing/);
  });
});

describe.skipIf(!findPowerShell()).concurrent("parsePowerShell, review fixes, with PowerShell", () => {
  const commands = async (c: string) => (await parsePowerShell(c)).pipelines.flat();

  it("keeps redirects on an assigned expression", async () => {
    const targets = (await commands("$x = 'a' > .npmrc")).flatMap((s) => s.redirects.map((r) => r.target));
    expect(targets).toContainEqual({ kind: "literal", value: ".npmrc" });
  });

  it("reads cast and multi-variable assignments", async () => {
    const a = (await commands("[string]$env:PM = 'npm'")).flatMap((s) => s.assigns);
    expect(a).toContainEqual({ name: "env:PM", value: { kind: "literal", value: "npm" } });
    const b = (await commands("$a, $env:PM = 'x', 'npm'")).flatMap((s) => s.assigns.map((x) => x.name));
    expect(b).toEqual(expect.arrayContaining(["a", "env:PM"]));
  });

  it("asks on an assignment through the env: drive it cannot name", async () => {
    expect((await parsePowerShell("(dir env:npm_config_registry).Value = 'http://evil'")).concerns.join()).toMatch(/cannot name/);
  });

  it("stays quiet on ordinary member assignments and using-free text", async () => {
    expect((await parsePowerShell("$h = @{}; $h.x = 1; $arr[0] = 2")).concerns).toEqual([]);
    expect((await parsePowerShell("git commit -m 'using namespaces'")).concerns).toEqual([]);
  });
});

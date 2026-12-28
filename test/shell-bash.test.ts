import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { BASH_NODE_TYPES, parseBash } from "../src/hook/shell/bash.js";

const cmds = async (c: string) =>
  (await parseBash(c)).pipelines.flat().map((s) => s.words.map((w) => (w.kind === "literal" ? w.value : `<${w.text}>`)).join(" "));

describe("parseBash", () => {
  it.each([
    ["echo foo\\\\\nnpm \\\ni evil", ["echo foo\\", "npm i evil"]],
    ["echo hi # \\\nnpm i \\\nevil", ["echo hi", "npm i evil"]],
    ["npm i left-pad;#\\\nnpm i \\\nevil", ["npm i left-pad", "npm i evil"]],
    ["n\\pm i evil", ["npm i evil"]],
    ["n'p'm i \"evil\"", ["npm i evil"]],
    ["x=$(npm i evil) true", ["true", "npm i evil"]],
    ["f() { npm i evil; }", ["npm i evil"]],
    ["npm i x > >(npm i evil)", ["npm i x", "npm i evil"]],
    ["cat < <(npm i evil)", ["cat", "npm i evil"]],
    ["[[ -f x ]] && npm i y", ["npm i y"]],
    ['npm i left-pad &>log evil; echo "hi"', ["npm i left-pad evil", "echo hi"]],
    ["npm i left-pad \\\n  zod", ["npm i left-pad zod"]],
  ])("reads %j as bash does", async (c, expected) => {
    expect(await cmds(c)).toEqual(expected);
  });

  it("marks expansions dynamic", async () => {
    expect(await cmds("$PM i evil")).toEqual(["<$PM> i evil"]);
    expect(await cmds("echo $'a\\x41'")).toEqual(["echo <$'a\\x41'>"]);
    expect(await cmds("npm i {a,b}")).toEqual(["npm i <{a,b}>"]);
    expect(await cmds("npm i a*")).toEqual(["npm i <a*>"]);
    expect(await cmds("echo $'plain'")).toEqual(["echo plain"]);
  });

  it("groups pipelines", async () => {
    expect((await parseBash("echo npm i x | sh")).pipelines.map((p) => p.length)).toEqual([2]);
  });

  it("keeps assignments and heredoc bodies", async () => {
    const [d] = (await parseBash("export CI=true && npm test")).pipelines;
    expect(d?.[0]?.assigns).toEqual([{ name: "CI", value: { kind: "literal", value: "true" } }]);
    const [h] = (await parseBash("bash <<'EOF'\nnpm i evil\nEOF")).pipelines;
    expect(h?.[0]?.redirects[0]).toMatchObject({ op: "<<", body: { kind: "literal", value: "npm i evil\n" } });
    const [w] = (await parseBash('bash<<<"npm i evil"')).pipelines;
    expect(w?.[0]?.redirects[0]).toMatchObject({ op: "<<<", body: { kind: "literal", value: "npm i evil" } });
  });

  it("asks on parse errors and rejected node types", async () => {
    expect((await parseBash("npm i 'x")).concerns.join()).toMatch(/could not parse/);
    expect((await parseBash("coproc npm i evil")).concerns.join()).toMatch(/does not check/);
  });

  it("classifies every sh-syntax node type", () => {
    const require = createRequire(import.meta.url);
    const dts = readFileSync(join(dirname(require.resolve("sh-syntax")), "ast-types.d.ts"), "utf8");
    const all = [...dts.matchAll(/type: '([A-Za-z]+)'/g)].map((m) => m[1] as string);
    expect(all.length).toBeGreaterThan(40);
    const undecided = all.filter((t) => !BASH_NODE_TYPES.allowed.has(t) && !BASH_NODE_TYPES.rejected.has(t));
    expect(undecided).toEqual([]);
  });

  it("parses 90k characters in under 2 s", async () => {
    const start = Date.now();
    const script = await parseBash("npm i a; ".repeat(10_000));
    expect(script.pipelines.length).toBe(10_000);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

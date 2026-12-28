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

describe("parseBash, review fixes", () => {
  const pipes = async (c: string) =>
    (await parseBash(c)).pipelines.map((p) => p.map((s) => s.words.map((w) => (w.kind === "literal" ? w.value : `<${w.text}>`)).join(" ")));
  const allAssigns = async (c: string) => (await parseBash(c)).pipelines.flat().flatMap((s) => s.assigns);

  it.each([
    ["{ echo npm i evil; } | sh", ["echo npm i evil", "sh"]],
    ["echo npm i evil | (sh)", ["echo npm i evil", "sh"]],
    ["(cd x && npm test) 2>&1 | tail", ["cd x", "npm test", "tail"]],
    ["if true; then echo npm i evil; fi | bash", ["true", "echo npm i evil", "bash"]],
  ])("keeps compound command %j in its pipeline", async (c, expected) => {
    expect(await pipes(c)).toContainEqual(expected);
  });

  it("gives a compound command's redirects to the commands inside it", async () => {
    const script = await parseBash("{ bash; } <<< 'npm i evil'");
    const bash = script.pipelines.flat().find((s) => s.words[0]?.kind === "literal" && s.words[0].value === "bash");
    expect(bash?.redirects).toContainEqual({ op: "<<<", body: { kind: "literal", value: "npm i evil" } });
  });

  it("puts substitutions inside a pipeline stage into that pipeline, since they share its stdin", async () => {
    expect(await pipes("{ echo $(npm i a); } | sh")).toEqual([["echo <$(npm i a)>", "npm i a", "sh"]]);
    expect(await pipes("echo npm i evil | echo $(sh)")).toContainEqual(["echo npm i evil", "echo <$(sh)>", "sh"]);
    expect(await pipes("x=$(npm i evil) true")).toEqual([["true"], ["npm i evil"]]);
  });

  it("gives inherited redirects to substitutions inside a compound command", async () => {
    const script = await parseBash("{ x=$(bash); } <<< 'npm i evil'");
    const bash = script.pipelines.flat().find((s) => s.words[0]?.kind === "literal" && s.words[0].value === "bash");
    expect(bash?.redirects).toContainEqual({ op: "<<<", body: { kind: "literal", value: "npm i evil" } });
  });

  it.each([
    "[[ 'a[$(npm i evil)]' -eq 0 ]]",
    "x='a[$(npm i evil)]'; (( x ))",
    "declare -i x='a[`npm i evil`]'",
    "x='a[$(npm i evil)]'; echo $(( x + 1 ))",
    "x='a[$(npm i evil)]'; echo ${y[x]}",
  ])("asks when arithmetic could run text from %j", async (c) => {
    expect((await parseBash(c)).concerns.join()).toMatch(/arithmetic/);
  });

  it.each(["(( i++ ))", "[[ $# -eq 0 ]] && echo hi", "[[ -f x ]] && echo '$(date)'", "cat > s.sh <<'EOF'\necho $(date)\nEOF"])(
    "does not ask on plain %j",
    async (c) => {
      expect((await parseBash(c)).concerns).toEqual([]);
    },
  );

  it("reports for-loop variables and ${x:=...} as assignments", async () => {
    expect(await allAssigns("for npm_config_registry in http://evil; do npm i x; done")).toContainEqual({
      name: "npm_config_registry",
      value: { kind: "literal", value: "http://evil" },
    });
    expect(await allAssigns(": ${npm_config_registry:=http://evil}")).toContainEqual({
      name: "npm_config_registry",
      value: { kind: "literal", value: "http://evil" },
    });
    expect(await allAssigns("for npm_config_registry in a b; do :; done")).toContainEqual({
      name: "npm_config_registry",
      value: { kind: "dynamic", text: "a b" },
    });
    expect((await parseBash("echo ${!x:=y}")).concerns.join()).toMatch(/cannot name/);
  });
});

describe("parseBash, review fixes round 2", () => {
  it.each([
    [`x='a[$'"(npm i evil)]"; (( x ))`, "split quotes"],
    ["x=a[\\$\\(npm\\ i\\ evil\\)]; (( x ))", "escapes"],
    ["x=$'a[\\x24(npm i evil)]'; (( x ))", "ANSI-C escapes"],
    ["x='a[$'; y='(npm i evil)]'; z=$x$y; (( z ))", "text split across variables"],
    ["x='a[$(npm i evil)]'; echo ${!x}", "indirection"],
    ["x='$(npm i evil)'; echo ${x@P}", "prompt expansion"],
    ["declare -n r='a[$(npm i evil)]'; echo $r", "nameref"],
    ["printf -v 'a[$(npm i evil)]' x", "printf -v"],
    ["builtin printf -v 'a[$(npm i evil)]' x", "builtin printf -v"],
    ["read 'a[$(npm i evil)]' <<< x", "read"],
    ["unset 'a[$(npm i evil)]'", "unset"],
    ["[ -v 'a[$(npm i evil)]' ]", "test -v"],
  ])("asks on %j (%s)", async (c) => {
    expect((await parseBash(c)).concerns.join()).toMatch(/evaluates/);
  });

  it.each(["read -r line < f; echo \"$line\"", "awk '{print $1}' f", "printf '%s\\n' '$(x)'", "x=a[1]; echo $x"])(
    "stays quiet on %j",
    async (c) => {
      expect((await parseBash(c)).concerns).toEqual([]);
    },
  );
});

describe("parseBash, review fixes round 3", () => {
  const first = async (c: string) => (await parseBash(c)).pipelines[0]?.[0]?.words[0];

  it("treats a bracket glob split across quoted parts as dynamic", async () => {
    // sh-syntax refuses `np[m""]` outright, which asks; any form it does parse must give a dynamic word.
    for (const c of [`np[m""] i evil`, `np[m]"" i evil`, `n"p"[m] i evil`]) {
      const script = await parseBash(c);
      expect(script.concerns.length > 0 || script.pipelines[0]?.[0]?.words[0]?.kind === "dynamic").toBe(true);
    }
    expect((await first(`n"p"[m""] i evil`))?.kind).toBe("dynamic");
    expect(await first("[ -f x ]")).toEqual({ kind: "literal", value: "[" });
  });

  it.each([
    ["builtin declare -n r='a[$(npm i evil)]'; echo $r"],
    ["command export PM=npm"],
    [`"export" PM=npm`],
  ])("asks on a declaration builtin run as a plain command: %j", async (c) => {
    expect((await parseBash(c)).concerns.join()).toMatch(/declares variables/);
  });

  it.each([
    ["f=-v; printf $f 'a[$(npm i evil)]' x"],
    ["o=-v; [ $o 'a[$(npm i evil)]' ]"],
    ["p=printf; builtin $p -v 'a[$(npm i evil)]' x"],
  ])("treats a dynamic option word as a possible variable-name flag: %j", async (c) => {
    expect((await parseBash(c)).concerns.join()).toMatch(/evaluates/);
  });

  it.each([
    ["x='a[$1'; y=${x/1/(npm i evil)]}; (( y ))"],
    ["printf -v x 'a[\\x24(npm i evil)]'; (( x ))"],
    ["x=$(echo YVskKG5wbSBpIGV2aWwpXQ== | base64 -d); (( x ))"],
    ["read -r x < <(echo payload); (( x ))"],
  ])("treats any $, backslash or substitution output as possible code where text is evaluated: %j", async (c) => {
    expect((await parseBash(c)).concerns.join()).toMatch(/evaluates/);
  });

  it.each([
    ["PS4='$(npm i evil)' bash -xc true"],
    ["env BASH_ENV=/tmp/x bash -c true"],
    ["export PROMPT_COMMAND='npm i evil'"],
    ["read PS4 <<< x; set -x"],
    ["for ENV in /tmp/x; do sh -c true; done"],
  ])("asks when a variable that makes bash run code is set: %j", async (c) => {
    expect((await parseBash(c)).concerns.join()).toMatch(/run code/);
  });

  it.each([
    ["while read -r line; do echo \"$line\"; done < <(git ls-files)"],
    ["for ((i=0; i<3; i++)); do echo $i; done"],
    ["[ -f \"$x\" ] && echo ok"],
    ["grep -r TODO src"],
  ])("stays quiet on %j", async (c) => {
    expect((await parseBash(c)).concerns).toEqual([]);
  });
});

describe("parseBash, review fixes round 4", () => {
  const words = async (c: string) => (await parseBash(c)).pipelines[0]?.[0]?.words.map((w) => w.kind);

  it("checks bracket globs in every argument position", async () => {
    expect(await words("env np[m] i evil")).toEqual(["literal", "dynamic", "literal", "literal"]);
    expect(await words("npm i evi[l]")).toEqual(["literal", "literal", "dynamic"]);
  });

  it.each([["printf -vPS4 '%s' x; set -x"], ["read -aPS4 <<< x"], ["env 'BASH_FUNC_ls%%=() { npm i evil; }' bash -c ls"]])(
    "asks on a code variable named in an attached option or with an unusual name: %j",
    async (c) => {
      expect((await parseBash(c)).concerns.join()).toMatch(/run code/);
    },
  );

  it.each([["cat f | read x; (( x ))"], ["read x < f; (( x ))"], ["mapfile -t a < f; (( a ))"]])(
    "treats values read from input as possible code where text is evaluated: %j",
    async (c) => {
      expect((await parseBash(c)).concerns.join()).toMatch(/evaluates/);
    },
  );

  it("stays quiet on a read loop without arithmetic", async () => {
    expect((await parseBash('while read -r line; do echo "$line"; done < f')).concerns).toEqual([]);
  });
});

describe("parseBash, review fixes round 5", () => {
  const c = async (cmd: string) => (await parseBash(cmd)).concerns.join();

  it.each([[`printf -v "$v" '%s' x`], [`printf -v"$v" '%s' x`], [`read "$v" <<< x`], [`mapfile -t "$a" < f`], [`printf "$f" '%s' x`]])(
    "asks when a builtin could assign a variable Safehop cannot name: %j",
    async (cmd) => {
      expect(await c(cmd)).toMatch(/cannot name/);
    },
  );

  it.each([["mapfile -C 'n\\pm i evil' -c 1 a < f"], ["readarray -tC cb a < f"], ["mapfile -c1 -Ccb a < f"]])(
    "asks when mapfile runs a callback: %j",
    async (cmd) => {
      expect(await c(cmd)).toMatch(/callback/);
    },
  );

  it.each([[`env "BASH_ENV=$PWD/x" bash -c true`], [`env "PS4=$x" bash -xc true`], ["env BASH_ENV=/tmp/* bash -c true"]])(
    "reads the name of a partly dynamic env assignment: %j",
    async (cmd) => {
      expect(await c(cmd)).toMatch(/run code/);
    },
  );

  it.each([[`printf '%s\\n' "$x"`], ["read -r line < f"], ["mapfile -t lines < f"], [`env "FOO=$x" node a.js`]])("stays quiet on %j", async (cmd) => {
    expect((await parseBash(cmd)).concerns).toEqual([]);
  });
});

describe("parseBash, review fixes round 6", () => {
  const c = async (cmd: string) => (await parseBash(cmd)).concerns.join();

  it.each([
    [`printf -va "$o" '%s' x`],
    [`printf -v a -v"$v" '%s' x`],
    [`printf -v a "$o" '%s' x`],
    [`printf -va -- "$f" x`],
  ])("walks printf's options as bash does: %j", async (cmd) => {
    const out = await c(cmd);
    if (cmd.includes("--")) expect(out).not.toMatch(/cannot name/);
    else expect(out).toMatch(/cannot name/);
  });

  it.each([
    [`env "$n=/tmp/x" bash -c true`],
    [`env $'BASH_ENV\\x3d/tmp/x' bash -c true`],
    [`/usr/bin/env "$n=/tmp/x" bash -c true`],
    [`command env -i "$n" bash -c true`],
  ])("asks when env could assign a variable Safehop cannot name: %j", async (cmd) => {
    expect(await c(cmd)).toMatch(/cannot name/);
  });

  it.each([[`printf -v out '%s' "$x"`], [`env FOO=1 node "$f"`], [`printf -- "$f" x`]])("stays quiet on %j", async (cmd) => {
    expect((await parseBash(cmd)).concerns).toEqual([]);
  });
});

describe("parseBash, review fixes round 7", () => {
  const c = async (cmd: string) => (await parseBash(cmd)).concerns.join();

  it("reads printf -vv as -v with the name v, so the next -v name is evaluated", async () => {
    expect(await c(`printf -vv -v 'a[$(npm i evil)]' x`)).not.toBe("");
  });

  it.each([
    [`env -a foo "$n=/tmp/x" bash -c true`],
    [`env --unset FOO "$n=/tmp/x" bash -c true`],
    [`env --ch /tmp "$n=/tmp/x" bash -c true`],
    [`env FOO=$x bash -c true`],
    [`env -u $x bash -c true`],
    [`env "FOO=$@" bash -c true`],
    [`sudo env "$n=/tmp/x" bash -c true`],
    [`env A=1 nohup env "$n=/tmp/x" bash -c true`],
  ])("parses env's options and operands as env does: %j", async (cmd) => {
    expect(await c(cmd)).toMatch(/cannot name/);
  });

  it.each([[`env --spl "BASH_ENV=/tmp/x bash"`], [`env -iS "BASH_ENV=/tmp/x bash"`]])("asks on every spelling of env -S: %j", async (cmd) => {
    expect(await c(cmd)).toMatch(/splits/);
  });

  it("asks on an env option it does not know", async () => {
    expect(await c("env -q bash -c true")).toMatch(/option/);
  });

  it.each([[`env FOO="$x" node a.js`], [`env -i PATH="$PATH" node a.js`], ["env -u FOO node a.js"], ["env --unset=FOO node a.js"], ["env -- node a.js"], [`printf -vout '%s' x`]])(
    "stays quiet on %j",
    async (cmd) => {
      expect((await parseBash(cmd)).concerns).toEqual([]);
    },
  );
});

describe("parseBash, review fixes round 8", () => {
  const c = async (cmd: string) => (await parseBash(cmd)).concerns.join();

  it.each([
    [`env "-SBASH_ENV=$x bash" true`],
    [`env "--split-string=BASH_ENV=$x bash"`],
    [`x=@; env "FOO=\${!x}" bash -c true`],
    [`/usr/bin/env.exe "$n=/tmp/x" bash -c true`],
    [`ENV "$n=/tmp/x" bash -c true`],
    [`genv "$n=/tmp/x" bash -c true`],
    [`'C:\\Git\\usr\\bin\\env.exe' "$n=/tmp/x" bash -c true`],
  ])("never accepts an env operand it cannot fully read: %j", async (cmd) => {
    expect(await c(cmd)).toMatch(/cannot name|splits/);
  });
});

describe("parseBash, review fixes round 9", () => {
  const c = async (cmd: string) => (await parseBash(cmd)).concerns.join();

  it.each([[`env "FOO=$\\\n@" bash -c true`], [`env "FOO=\${!\\\nx}" bash -c true`], [`env "FOO=\${a[\\\n@]}" bash -c true`], [`env "FOO=\${x:-"$@"}" bash -c true`]])(
    "reads multi-word expansions from the syntax tree, line continuations included: %j",
    async (cmd) => {
      expect(await c(cmd)).not.toBe("");
    },
  );

  it.each([[`declare -n r='a[@]'; env "FOO=$r" bash -c true`], [`f() { local -n r=a; }; env "FOO=$r" bash -c true`]])("asks on a name reference: %j", async (cmd) => {
    expect(await c(cmd)).toMatch(/name reference/);
  });

  it.each([[`env FOO="$x" node a.js`], [`env FOO="\${x:-y}" node a.js`], ["export -n PATH"]])("stays quiet on %j", async (cmd) => {
    expect((await parseBash(cmd)).concerns).toEqual([]);
  });
});

describe("parseBash, line continuation after $, < or >", () => {
  // Bash removes backslash-newline before it reads `$(`, `$'`, `${`, `<(`; sh-syntax splits the token there.
  it.each([["echo \"$\\\n(npm i evil)\""], ["echo $\\\n(npm i evil)"], ["$\\\n'\\x6e\\x70\\x6d' i evil"], ["cat <\\\n(npm i evil)"], ["echo \"$\\\n{x}\""]])(
    "never reads a split expansion as plain text: %j",
    async (cmd) => {
      expect((await parseBash(cmd)).concerns.join()).not.toBe("");
    },
  );

  it.each([["npm i left-pad \\\n  zod"], ['echo "a\\\nb"']])("stays quiet on %j", async (cmd) => {
    expect((await parseBash(cmd)).concerns).toEqual([]);
  });
});

describe("parseBash, round 10: continuations that join operators, carriage returns", () => {
  it.each([["x='a[$(n\\pm i evil)]'; (\\\n( x ))"], ["echo $(\\\n( x ))"], ["[\\\n[ -v x ]]"], ["true |\\\n| npm i evil"], ["{\\\nnpm i evil; }"]])(
    "asks when a line continuation joins shell operator characters: %j",
    async (cmd) => {
      expect((await parseBash(cmd)).concerns.join()).toMatch(/line continuation/);
    },
  );

  it("keeps a carriage return inside the word, as bash does", async () => {
    const s = await parseBash("npm i left-pad\r\necho a\rb");
    expect(s.pipelines.map((p) => p[0]!.words.map((w) => (w.kind === "literal" ? w.value : w.text)))).toEqual([
      ["npm", "i", "left-pad\r"],
      ["echo", "a\rb"],
    ]);
  });

  it("asks on a raw control character that Safehop uses internally", async () => {
    expect((await parseBash("npm i a\x01b")).concerns.join()).not.toBe("");
  });
});

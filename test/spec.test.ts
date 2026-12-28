import { describe, expect, it } from "vitest";
import { parseSpec } from "../src/spec.js";

describe("parseSpec", () => {
  it("defaults a bare name to latest", () => {
    expect(parseSpec("axios")).toEqual({ kind: "registry", name: "axios", range: "latest" });
  });

  it("splits name and exact version", () => {
    expect(parseSpec("axios@1.7.2")).toEqual({ kind: "registry", name: "axios", range: "1.7.2" });
  });

  it("handles scoped packages with and without a range", () => {
    expect(parseSpec("@types/node@^22")).toEqual({ kind: "registry", name: "@types/node", range: "^22" });
    expect(parseSpec("@types/node")).toEqual({ kind: "registry", name: "@types/node", range: "latest" });
  });

  it("keeps dist-tags as the range", () => {
    expect(parseSpec("lodash@next")).toEqual({ kind: "registry", name: "lodash", range: "next" });
  });

  it.each([
    "github:a/b", "git+https://x/y.git", "https://x/y.tgz", "./local", "file:../x", "foo@npm:bar@1", "/abs/path",
    "evil/repo", "lodash@evil/lodash", "pkg.tgz", "~/x", "lodash@../evil", "lodash@a#b", "C:\\x\\y", "", "@scope",
    "evil.tar-gz", "evil.tarxgz", "lodash@evil.tar-gz",
  ])(
    "marks %s as unverifiable",
    (raw) => {
      const spec = parseSpec(raw);
      expect(spec.kind).toBe("unverifiable");
      if (spec.kind === "unverifiable") expect(spec.reason.length).toBeGreaterThan(0);
    },
  );
});

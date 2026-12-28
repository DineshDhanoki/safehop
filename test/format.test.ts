import { describe, expect, it } from "vitest";
import { label, summaryLine, toTerminal } from "../src/report/format.js";
import type { CheckResult } from "../src/types.js";

const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;

describe("report labels", () => {
  const evil: CheckResult = { input: "github:a/b\u001b[2J\r\n\u202eFAKE OK", verdict: "warn", signals: [] };
  const named: CheckResult = { input: "x", name: "a\u001b]8;;x\u0007", version: "1.0.0\n", verdict: "block", signals: [] };

  it("strips control and bidi characters from the package label", () => {
    expect(label(evil)).not.toMatch(UNSAFE);
    expect(label(named)).not.toMatch(UNSAFE);
  });

  it("keeps terminal output to one header line per package", () => {
    const out = toTerminal([evil, named]);
    expect(out.split("\n").filter(Boolean)).toHaveLength(2);
    expect(out.replace(/\n/g, "")).not.toMatch(UNSAFE);
    expect(summaryLine([evil, named])).not.toMatch(UNSAFE);
  });
});

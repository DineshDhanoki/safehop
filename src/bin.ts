#!/usr/bin/env node
// A separate entry that always runs main, so no path quirk can turn the hook into a silent no-op.
import { main } from "./cli.js";

const code = await main(process.argv.slice(2), process.env).catch((err: unknown) => {
  process.stderr.write(`safehop: ${err instanceof Error ? err.message : String(err)}\n`);
  return 2;
});
// Exit only once stdout has flushed: on async pipes an early exit can cut off the hook's decision.
process.stdout.write("", () => process.exit(code));

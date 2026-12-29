import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // PowerShell tests start a real pwsh process (~1 s of CPU each). On a 2-core CI runner a cold start can pass
    // 5 s. 20 s stays above the parser's own 10 s timeout, so a stuck parse fails with Safehop's message.
    testTimeout: 20_000,
  },
});

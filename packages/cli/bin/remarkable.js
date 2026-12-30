#!/usr/bin/env node
// Thin entry point for the `remarkable` bin: the CLI itself is dist/main.js,
// which only runs main() when it knows it is being executed (not imported).
process.env["REMARKABLE_CLI_ENTRY"] = "1";
import("../dist/main.js").catch((error) => {
  process.stderr.write(`remarkable failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

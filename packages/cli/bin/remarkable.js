#!/usr/bin/env node
import("../dist/main.js").catch((error) => {
  process.stderr.write(`remarkable failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

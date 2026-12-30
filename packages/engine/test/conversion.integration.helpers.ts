import { execFileSync } from "node:child_process";

/**
 * Best-effort check that the converter's Chromium did not survive the tests.
 * Chromium headless children are named after the bundled binary, so a stray
 * process is visible by name.
 */
export function noConvertersLeft(): number {
  try {
    const output = execFileSync("ps", ["-o", "command", "-ax"], { encoding: "utf8" });
    return output.split("\n").filter((line) => line.includes("chrome-headless-shell") || line.includes("Chromium Helper")).length;
  } catch {
    return 0;
  }
}

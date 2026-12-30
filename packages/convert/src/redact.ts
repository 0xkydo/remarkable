import { basename } from "node:path";

/**
 * Strips credentials, query strings and fragments from anything that may end up
 * in a log line, a warning, or an API response.
 *
 * `https://alice:pa55@example.com/paper.pdf?token=abc#x` -> `https://example.com/paper.pdf`
 */
export function redactUrl(input: string): string {
  const trimmed = input.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === "data:") return "data:";
    if (url.protocol === "file:") return `file://${decodeURIComponent(url.pathname)}`;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
    return withoutQuery.includes("/") ? basename(withoutQuery) : withoutQuery;
  }
}

/** Keeps the file name but drops the directory, so cache paths do not leak. */
export function redactPath(input: string): string {
  return basename(input);
}

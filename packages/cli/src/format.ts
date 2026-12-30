import type { LibraryItemView, OpView } from "@remarkable/engine";

const pad = (value: string, width: number): string => (value.length >= width ? value : value + " ".repeat(width - value.length));
const padStart = (value: string, width: number): string => (value.length >= width ? value : " ".repeat(width - value.length) + value);

export function relativeTime(at: number | null, now = Date.now()): string {
  if (at === null) return "—";
  const delta = Math.max(0, now - at);
  const minutes = Math.round(delta / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 60) return `${days}d ago`;
  return new Date(at).toISOString().slice(0, 10);
}

export function formatOpsTable(ops: readonly OpView[], now = Date.now()): string {
  if (ops.length === 0) return "no uploads yet";
  const header = `${pad("STATE", 18)}${pad("DOC", 10)}${pad("ATTEMPTS", 9)}${pad("UPDATED", 12)}TITLE`;
  const lines = ops.map((op) => `${pad(op.evidence.label, 18)}${pad(op.docId.slice(0, 8), 10)}${pad(String(op.attempts), 9)}${pad(relativeTime(op.updatedAt, now), 12)}${op.title}`);
  return [header, ...lines].join("\n");
}

export function formatList(items: readonly LibraryItemView[], now = Date.now()): string {
  if (items.length === 0) return "library cache is empty";
  const rows = items.map((item) => ({
    state: item.sync.label,
    pages: item.kind === "folder" ? "—" : (item.pages ?? "?").toString(),
    modified: relativeTime(item.modifiedAt, now),
    name: `${item.hidden ? "• " : ""}${item.name}`,
    kind: item.kind,
    pdf: item.pdf.cached ? "cached" : item.pdf.hash === null ? "—" : "lazy",
  }));
  const nameWidth = Math.min(64, Math.max(12, ...rows.map((row) => row.name.length)));
  const header = `${pad("STATE", 18)}${pad("KIND", 8)}${padStart("PAGES", 5)}  ${pad("MODIFIED", 10)}${pad("PDF", 7)}${pad("NAME", nameWidth)}`;
  const lines = rows.map((row) => `${pad(row.state, 18)}${pad(row.kind, 8)}${padStart(row.pages, 5)}  ${pad(row.modified, 10)}${pad(row.pdf, 7)}${pad(row.name, nameWidth)}`);
  return [header, ...lines].join("\n");
}

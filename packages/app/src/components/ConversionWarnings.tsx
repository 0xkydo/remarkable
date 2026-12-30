import type { JSX } from "react";
import type { ConversionWarning } from "../types.js";

/**
 * A warning code says what happened; the impact says why a reader cares.
 * `text` warnings can change what the page says, `layout` warnings change how it
 * looks, `minor` ones are skipped details. Two warnings of the same count are not
 * the same news, so the UI never shows a bare `⚠6`.
 */
export type WarningImpact = "text" | "layout" | "minor";

const IMPACT: Record<string, WarningImpact> = {
  TEXT_LOSS: "text",
  NO_SELECTABLE_TEXT: "text",
  LOW_TEXT: "text",
  CLIPPED_CONTENT: "text",
  FONT_FAILED: "text",
  FONT_PENDING: "text",
  MATH_ERROR: "text",
  MATH_COLLAPSED: "text",
  HORIZONTAL_OVERFLOW: "layout",
  STICKY_HEADER: "layout",
  BLANK_PAGE: "layout",
  SPARSE_PAGE: "layout",
  TALL_BLOCK: "layout",
  IMAGE_FAILED: "layout",
  IFRAME: "minor",
  OUTLINE_MISSING: "minor",
  SETTLE_TIMEOUT: "minor",
  FUNCTION_TIMEOUT: "minor",
  SELECTOR_MISSING: "minor",
  INSPECT_UNAVAILABLE: "minor",
  METADATA_FAILED: "minor",
  METADATA_UNAVAILABLE: "minor",
  REQUEST_BLOCKED: "minor",
  BLOCKED_NETWORK: "minor",
};

const MEANING: Record<WarningImpact, string> = {
  text: "changes what the page says",
  layout: "changes how the PDF looks",
  minor: "detail that was skipped",
};

const BADGE: Record<WarningImpact, string> = { text: "text", layout: "layout", minor: "skipped" };

export function impactOf(warning: ConversionWarning): WarningImpact {
  return IMPACT[warning.code] ?? (warning.severity === "error" ? "text" : warning.severity === "warn" ? "layout" : "minor");
}

export interface WarningSummary {
  total: number;
  text: number;
  layout: number;
  minor: number;
  worst: WarningImpact | null;
}

export function summariseWarnings(warnings: readonly ConversionWarning[]): WarningSummary {
  const counts = { text: 0, layout: 0, minor: 0 };
  for (const warning of warnings) counts[impactOf(warning)] += 1;
  const worst: WarningImpact | null = counts.text > 0 ? "text" : counts.layout > 0 ? "layout" : counts.minor > 0 ? "minor" : null;
  return { total: warnings.length, ...counts, worst };
}

/** The short form for a chip: "6 warnings · 2 change the text". */
export function shortWarningLabel(warnings: readonly ConversionWarning[]): string {
  const summary = summariseWarnings(warnings);
  if (summary.total === 0) return "clean render";
  const head = `${summary.total} warning${summary.total === 1 ? "" : "s"}`;
  if (summary.text > 0) return `${head} · ${summary.text} change the text`;
  if (summary.layout > 0) return `${head} · ${summary.layout} change the layout`;
  return head;
}

/** One line a person can act on: "6 warnings · 2 can change the text · 3 change the layout". */
export function warningSentence(warnings: readonly ConversionWarning[]): string {
  const summary = summariseWarnings(warnings);
  if (summary.total === 0) return "clean render";
  const parts: string[] = [];
  if (summary.text > 0) parts.push(`${summary.text} can change the text`);
  if (summary.layout > 0) parts.push(`${summary.layout} change the layout`);
  if (summary.minor > 0) parts.push(`${summary.minor} skipped detail${summary.minor === 1 ? "" : "s"}`);
  return `${summary.total} warning${summary.total === 1 ? "" : "s"} · ${parts.join(" · ")}`;
}

export function WarningList({ warnings, compact = false }: { warnings: readonly ConversionWarning[]; compact?: boolean }): JSX.Element | null {
  if (warnings.length === 0) return null;
  if (compact) {
    const summary = summariseWarnings(warnings);
    return (
      <span
        className={`warn-chip warn-chip-${summary.worst ?? "minor"}${hasErrors(warnings) ? " warn-chip-error" : ""}`}
        title={warnings.map((warning) => `${warning.code} (${impactOf(warning)}): ${warning.message}`).join("\n")}
      >
        ⚠ {summary.text > 0 ? `${summary.text} text · ` : ""}
        {summary.total}
      </span>
    );
  }
  return (
    <div className="warning-block">
      <div className="warning-summary">{warningSentence(warnings)}</div>
      <ul className="warning-list">
        {warnings.map((warning) => {
          const impact = impactOf(warning);
          return (
            <li key={`${warning.code}-${warning.message}`} className={`warning warning-${impact}`}>
              <span className={`warning-badge badge-${impact}`} title={MEANING[impact]}>{BADGE[impact]}</span>
              <span className="warning-code">{warning.code}</span>
              <span className="warning-message">{warning.message}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function hasErrors(warnings: readonly ConversionWarning[]): boolean {
  return warnings.some((warning) => warning.severity === "error");
}

export function canHideText(warnings: readonly ConversionWarning[]): boolean {
  return warnings.some((warning) => impactOf(warning) === "text");
}

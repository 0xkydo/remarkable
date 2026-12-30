import type { JSX } from "react";
import type { ConversionWarning } from "../types.js";

export function WarningList({ warnings, compact = false }: { warnings: readonly ConversionWarning[]; compact?: boolean }): JSX.Element | null {
  if (warnings.length === 0) return null;
  if (compact) {
    return (
      <span className="warn-chip" title={warnings.map((warning) => `${warning.code}: ${warning.message}`).join("\n")}>
        ⚠ {warnings.length}
      </span>
    );
  }
  return (
    <ul className="warning-list">
      {warnings.map((warning) => (
        <li key={`${warning.code}-${warning.message}`} className={`warning warning-${warning.severity}`}>
          <span className="warning-code">{warning.code}</span>
          <span className="warning-message">{warning.message}</span>
        </li>
      ))}
    </ul>
  );
}

export function hasErrors(warnings: readonly ConversionWarning[]): boolean {
  return warnings.some((warning) => warning.severity === "error");
}

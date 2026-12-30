import type { JSX } from "react";
import type { FolderView } from "../types.js";

export interface SidebarProps {
  folders: FolderView[];
  counts: { visible: number; documents: number; folders: number; hidden: number };
  selectedFolder: string | null;
  onSelectFolder: (folderId: string | null) => void;
  showHidden: boolean;
  onToggleHidden: () => void;
}

export function Sidebar({ folders, counts, selectedFolder, onSelectFolder, showHidden, onToggleHidden }: SidebarProps): JSX.Element {
  const sorted = [...folders].sort((a, b) => a.name.localeCompare(b.name));
  const roots = sorted.filter((folder) => folder.parent === "" || !folders.some((candidate) => candidate.id === folder.parent));
  const childrenOf = (parentId: string): FolderView[] => sorted.filter((folder) => folder.parent === parentId);

  const renderFolder = (folder: FolderView, depth: number): JSX.Element => (
    <div key={folder.id}>
      <button
        type="button"
        className={`tree-row${selectedFolder === folder.id ? " tree-row-active" : ""}`}
        style={{ paddingLeft: `${12 + depth * 14}px` }}
        onClick={() => onSelectFolder(selectedFolder === folder.id ? null : folder.id)}
      >
        <span className="tree-caret">{childrenOf(folder.id).length > 0 ? "▾" : "·"}</span>
        <span className="tree-name">{folder.name}</span>
        <span className="tree-count">{folder.count}</span>
      </button>
      {childrenOf(folder.id).map((child) => renderFolder(child, depth + 1))}
    </div>
  );

  return (
    <aside className="sidebar">
      <div className="sidebar-section">
        <div className="sidebar-label">Library</div>
        <button type="button" className={`tree-row${selectedFolder === null ? " tree-row-active" : ""}`} onClick={() => onSelectFolder(null)}>
          <span className="tree-caret">▾</span>
          <span className="tree-name">All papers</span>
          <span className="tree-count">{counts.visible}</span>
        </button>
        {roots.map((folder) => renderFolder(folder, 0))}
      </div>

      <div className="sidebar-section">
        <div className="sidebar-label">Cache</div>
        <div className="sidebar-stat">
          <span>{counts.documents} documents</span>
          <span>{counts.folders} folders</span>
        </div>
        <button type="button" className={`tree-row tree-row-quiet${showHidden ? " tree-row-active" : ""}`} onClick={onToggleHidden}>
          <span className="tree-caret">◇</span>
          <span className="tree-name">Trash and orphans</span>
          <span className="tree-count">{counts.hidden}</span>
        </button>
      </div>

      <div className="sidebar-foot">
        <div className="sidebar-hint">Badges describe evidence: a root read is not device proof.</div>
      </div>
    </aside>
  );
}

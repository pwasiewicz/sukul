// Wiersz drzewa: ikona, etykieta, edycja nazwy.

import { memo, useEffect, useRef } from "react";
import { isLeafNode, searchableName } from "./treeNodes";
import { EngineBadge } from "../../ui/EngineBadge";
import {
  ChevronRightIcon,
  ColumnIcon,
  ConstraintIcon,
  DatabaseIcon,
  FolderIcon,
  FunctionIcon,
  IndexIcon,
  KeyIcon,
  ProcedureIcon,
  SchemaIcon,
  ShieldIcon,
  TableIcon,
  TriggerIcon,
  UserIcon,
  UsersIcon,
  ViewIcon,
} from "../../ui/Icons";
import type { DbTreeNode } from "../../../types/database";
import { connectionColorHex } from "../../../utils/connectionColors";
import { ROLE_FOLDERS } from "../../../utils/principal";

const ROUTINE_COLOR = "text-[#b480e0]";

function NodeIcon({ node }: { node: DbTreeNode }) {
  switch (node.type) {
    case "folder":
      return <FolderIcon size={15} className="text-warning shrink-0" />;
    case "server":
      return <EngineBadge engine={node.meta?.engine} size={15} dimmed={!node.meta?.isConnected} />;
    case "database":
      return <DatabaseIcon size={14} className="text-accent shrink-0" />;
    case "schema":
      return <SchemaIcon size={14} className="text-text-secondary shrink-0" />;
    case "category":
      return node.id.startsWith("sec-")
        ? <ShieldIcon size={14} className="text-text-muted shrink-0" />
        : <FolderIcon size={14} className="text-text-muted shrink-0" />;
    case "security":
      return <FolderIcon size={14} className="text-text-muted shrink-0" />;
    case "principal": {
      const dim = node.meta?.principal?.disabled ? " opacity-50" : "";
      return node.meta?.security && ROLE_FOLDERS.includes(node.meta.security.kind)
        ? <UsersIcon size={14} className={`text-success shrink-0${dim}`} />
        : <UserIcon size={14} className={`text-accent shrink-0${dim}`} />;
    }
    case "table":
      return <TableIcon size={14} className="text-accent shrink-0" />;
    case "view":
      return <ViewIcon size={14} className="text-success shrink-0" />;
    case "routine":
      return node.meta?.routineType === "PROCEDURE"
        ? <ProcedureIcon size={14} className={`${ROUTINE_COLOR} shrink-0`} />
        : <FunctionIcon size={14} className={`${ROUTINE_COLOR} shrink-0`} />;
    case "column":
      return node.meta?.isPrimaryKey
        ? <KeyIcon size={13} className="text-warning shrink-0" />
        : node.meta?.isForeignKey
          ? <KeyIcon size={13} className="text-text-secondary shrink-0" />
          : <ColumnIcon size={13} className="text-text-muted shrink-0" />;
    case "child": {
      const kind = node.meta?.child?.kind;
      const dim = node.meta?.child?.disabled ? " opacity-50" : "";
      switch (kind) {
        case "pk":
          return <KeyIcon size={13} className={`text-warning shrink-0${dim}`} />;
        case "unique":
        case "fk":
          return <KeyIcon size={13} className={`text-text-secondary shrink-0${dim}`} />;
        case "index":
          return <IndexIcon size={13} className={`text-accent shrink-0${dim}`} />;
        case "trigger":
          return <TriggerIcon size={13} className={`${ROUTINE_COLOR} shrink-0${dim}`} />;
        default:
          return <ConstraintIcon size={13} className={`text-success shrink-0${dim}`} />;
      }
    }
    default:
      return null;
  }
}

/** Nazwa + wyszarzony dopisek (`meta.detail`: typ kolumny, kolumny indeksu, zdarzenia triggera). */
function NodeLabel({ node, query }: { node: DbTreeNode; query: string }) {
  const name = searchableName(node);
  const rest = node.name.slice(name.length);
  const detail = node.meta?.detail;
  const disabled = node.meta?.child?.disabled;
  return (
    <span className="truncate" title={detail ? `${name} (${detail})` : undefined}>
      <span className={disabled ? "text-text-muted line-through" : ""}>
        <Highlight text={name} query={node.type === "category" ? "" : query} />
      </span>
      {rest}
      {detail && <span className="text-text-muted"> ({detail})</span>}
      {disabled && <span className="text-text-muted"> disabled</span>}
    </span>
  );
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const idx = text.toLowerCase().indexOf(query);
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="bg-warning/30 text-inherit rounded-sm">{text.slice(idx, idx + query.length)}</mark>
      {text.slice(idx + query.length)}
    </>
  );
}

interface TreeRowProps {
  node: DbTreeNode;
  depth: number;
  isOpen: boolean;
  isLoading: boolean;
  /** Trwa "Script as" dla tego wezla. */
  isScripting: boolean;
  isSelected: boolean;
  isDropTarget: boolean;
  query: string;
  /** Edycja nazwy w wierszu (F2); "busy" = zmiana trwa na serwerze. */
  rename?: "edit" | "busy";
  /** Tekst wpisany przed odmontowaniem wiersza (przewiniecie). */
  renameDraft: string | null;
  onRenameSubmit: (node: DbTreeNode, value: string | null) => void;
  onRenameDraft: (value: string) => void;
  onClick: (node: DbTreeNode, isOpen: boolean) => void;
  onDoubleClick: (node: DbTreeNode) => void;
  onContextMenu: (node: DbTreeNode | null, e: React.MouseEvent) => void;
  onMouseDown: (e: React.MouseEvent, node: DbTreeNode) => void;
}

export const TreeRow = memo(function TreeRow({
  node,
  depth,
  isOpen,
  isLoading,
  isScripting,
  isSelected,
  isDropTarget,
  query,
  rename,
  renameDraft,
  onRenameSubmit,
  onRenameDraft,
  onClick,
  onDoubleClick,
  onContextMenu,
  onMouseDown,
}: TreeRowProps) {
  const isLeaf = isLeafNode(node);
  const isCategory = node.type === "category";
  const isDisconnectedServer = node.type === "server" && !node.meta?.isConnected;

  return (
    <div
      className={`flex items-center gap-1.5 h-[26px] pr-2 ${isScripting ? "cursor-progress" : "cursor-pointer"} text-[12.5px] select-none rounded-md
        ${isDisconnectedServer ? "text-text-muted" : "text-text-primary"}
        ${isSelected ? "bg-accent/20" : "hover:bg-text-primary/5"}
        ${isDropTarget ? "bg-accent/20 outline outline-1 outline-accent" : ""}`}
      style={{ paddingLeft: `${depth * 16 + 4}px` }}
      data-node-id={node.id}
      data-ws-id={node.meta?.workspaceId}
      data-node-type={node.type}
      onClick={() => onClick(node, isOpen)}
      onDoubleClick={() => onDoubleClick(node)}
      onContextMenu={(e) => onContextMenu(node, e)}
      onMouseDown={(e) => onMouseDown(e, node)}
    >
      {isLoading || isScripting || rename === "busy" ? (
        <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
          <span className="w-2.5 h-2.5 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
        </span>
      ) : isLeaf ? (
        <span className="w-3.5 shrink-0" />
      ) : (
        <ChevronRightIcon
          size={14}
          className={`shrink-0 text-text-muted transition-transform duration-100 ${isOpen ? "rotate-90" : ""}`}
        />
      )}
      <NodeIcon node={node} />
      {rename ? (
        <RenameInput
          initial={renameDraft ?? (node.type === "database" ? (node.meta?.database ?? node.name) : node.name)}
          busy={rename === "busy"}
          // Zmiana na serwerze tylko po Enter - przypadkowe klikniecie obok nie robi ALTER DATABASE
          commitOnBlur={node.type !== "database"}
          onSubmit={(value) => onRenameSubmit(node, value)}
          onDraft={onRenameDraft}
        />
      ) : (
        <NodeLabel node={node} query={query} />
      )}
      {node.type === "server" && connectionColorHex(node.meta?.color) && (
        <span
          className="w-2 h-2 rounded-full shrink-0"
          style={{ backgroundColor: connectionColorHex(node.meta?.color), opacity: node.meta?.isConnected ? 1 : 0.5 }}
        />
      )}
      {isScripting && (
        <span className="ml-auto pl-2 shrink-0 text-[11px] text-accent animate-pulse">Scripting…</span>
      )}
      {((isCategory && !node.meta?.hideCount) || node.type === "security") && node.children && node.children.length > 0 && (
        <span className="ml-auto pl-2 text-[11px] text-text-muted">{node.children.length}</span>
      )}
    </div>
  );
});

const stopEvent = (e: React.SyntheticEvent) => e.stopPropagation();

/** Pole nazwy w wierszu: Enter = zatwierdz, Escape = anuluj, blur = zatwierdz albo anuluj
 *  (`commitOnBlur`). Zdarzenia nie ida do wiersza ani drzewa (klik, DnD, Delete = DROP DATABASE). */
function RenameInput({
  initial,
  busy,
  commitOnBlur,
  onSubmit,
  onDraft,
}: {
  initial: string;
  busy: boolean;
  commitOnBlur: boolean;
  onSubmit: (value: string | null) => void;
  onDraft: (value: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.select();
  }, []);
  // Po bledzie (koniec busy) albo zamknieciu ask() fokus wraca do pola
  useEffect(() => {
    if (!busy) ref.current?.focus();
  }, [busy]);
  return (
    <input
      ref={ref}
      defaultValue={initial}
      readOnly={busy}
      spellCheck={false}
      className="flex-1 min-w-0 h-[20px] px-1 -ml-1 rounded-sm bg-bg-app border border-accent outline-none text-[12.5px] text-text-primary read-only:opacity-60"
      onChange={(e) => onDraft(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (busy) return;
        if (e.key === "Enter") {
          e.preventDefault();
          onSubmit(e.currentTarget.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          onSubmit(null);
        }
      }}
      onBlur={(e) => onSubmit(commitOnBlur ? e.currentTarget.value : null)}
      onMouseDown={stopEvent}
      onClick={stopEvent}
      onDoubleClick={stopEvent}
      onContextMenu={stopEvent}
    />
  );
}

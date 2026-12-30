import { TxBadge } from "./TransactionControls";
import { EngineBadge } from "../ui/EngineBadge";
import { CloseIcon, FileIcon, PlusIcon } from "../ui/Icons";
import type { EditorTab, SavedConnectionConfig } from "../../types/database";
import { connectionColorHex } from "../../utils/connectionColors";
import { openTx } from "../../utils/transactions";

interface EditorTabBarProps {
  tabs: EditorTab[];
  activeTabId: string | null;
  activeConnections: Map<string, string>;
  /** workspaceId → konfiguracja (silnik, kolor) */
  connConfigs: Map<string, SavedConnectionConfig>;
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => Promise<void>;
  onNewSql: () => void;
}

/** Pasek kart edytora. */
export function EditorTabBar({
  tabs,
  activeTabId,
  activeConnections,
  connConfigs,
  onSelect,
  onClose,
  onNewSql,
}: EditorTabBarProps) {
  return (
    <div className="h-10 flex items-center gap-0.5 px-1.5 border-b border-border shrink-0 overflow-x-auto overflow-y-hidden">
      {tabs.map((tab) => {
        const isActive = tab.id === activeTabId;
        const isConnected = activeConnections.has(tab.workspaceId);
        const colorHex = connectionColorHex(connConfigs.get(tab.workspaceId)?.color);
        const tx = openTx(tab, activeConnections);
        return (
          <div
            key={tab.id}
            className={`group relative flex items-center gap-1.5 h-7 pl-2 pr-1 rounded-md text-[12.5px] cursor-pointer shrink-0 select-none transition-colors
              ${isActive ? "bg-bg-elevated text-text-primary" : "text-text-secondary hover:bg-bg-elevated/60 hover:text-text-primary"}`}
            onClick={() => onSelect(tab.id)}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                void onClose(tab.id);
              }
            }}
            title={tab.filePath ?? tab.title}
            style={colorHex ? { boxShadow: `inset 2px 0 0 ${colorHex}` } : undefined}
          >
            {tab.isExecuting ? (
              <span className="w-3.5 h-3.5 flex items-center justify-center">
                <span className="w-3 h-3 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
              </span>
            ) : tab.filePath ? (
              <FileIcon size={14} className={isConnected ? "text-accent" : "text-text-muted"} />
            ) : (
              <EngineBadge engine={connConfigs.get(tab.workspaceId)?.engine} size={14} dimmed={!isConnected} />
            )}
            <span className={`truncate max-w-[180px] ${!isConnected ? "italic opacity-70" : ""}`}>
              {tab.title}
            </span>
            {tx && <TxBadge status={tx} />}
            <button
              onClick={(e) => {
                e.stopPropagation();
                void onClose(tab.id);
              }}
              className={`w-5 h-5 flex items-center justify-center rounded text-text-muted hover:text-text-primary hover:bg-text-primary/10 cursor-pointer
                ${isActive ? "" : "opacity-0 group-hover:opacity-100"}`}
              title="Close (Ctrl+W)"
            >
              <CloseIcon size={12} />
            </button>
            {isActive && (
              <span className="absolute left-2 right-2 -bottom-[5px] h-[2px] rounded-full bg-accent" />
            )}
          </div>
        );
      })}
      <button
        className="tool-btn h-7 min-w-7 ml-0.5"
        onClick={onNewSql}
        title="New SQL (Ctrl+N)"
      >
        <PlusIcon size={14} />
      </button>
    </div>
  );
}

import type { RefObject } from "react";
import type { SqlEditorHandle } from "../Editor/SqlEditor";
import { TopMenu } from "./TopMenu";
import { TxToolbar } from "./TransactionControls";
import { AppLogo, EngineBadge } from "../ui/EngineBadge";
import { PlanIcon, PlayAllIcon, PlayIcon, PlusIcon, SettingsIcon, StopIcon } from "../ui/Icons";
import type { DatabaseEngine, EditorTab } from "../../types/database";
import type { OpenTxStatus } from "../../utils/transactions";

interface MainToolbarProps {
  editorRef: RefObject<SqlEditorHandle | null>;
  activeTab: EditorTab | null;
  connectionName: string;
  /** Polaczenie aktywnej karty jest otwarte */
  isConnected: boolean;
  engine: DatabaseEngine | undefined;
  colorHex: string | undefined;
  activeTx: OpenTxStatus | null;
  isEndingTx: boolean;
  isCancelling: boolean;
  onEndTx: (commit: boolean) => void;
  onCancelQuery: () => void;
  onNewSql: () => void;
  onOpenSql: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onScreenshot: () => void;
  onNewConnection: () => void;
  onOpenSettings: () => void;
}

/** Pasek glowny: menu File, polaczenie karty, Run/Script/Explain/Stop, transakcja. */
export function MainToolbar({
  editorRef,
  activeTab,
  connectionName,
  isConnected,
  engine,
  colorHex,
  activeTx,
  isEndingTx,
  isCancelling,
  onEndTx,
  onCancelQuery,
  onNewSql,
  onOpenSql,
  onSave,
  onSaveAs,
  onScreenshot,
  onNewConnection,
  onOpenSettings,
}: MainToolbarProps) {
  const isExecuting = !!activeTab?.isExecuting;

  return (
    <header className="h-11 flex items-center gap-1 px-2 bg-bg-header shrink-0 select-none">
      <div className="flex items-center gap-2 pl-1 pr-2">
        <AppLogo size={22} />
        <span className="font-semibold text-[13px] tracking-tight">Sukul</span>
      </div>
      <TopMenu
        onNewSql={onNewSql}
        onOpenSql={onOpenSql}
        onSave={onSave}
        onSaveAs={onSaveAs}
        onFormatSql={activeTab && !activeTab.isLargeFile && !activeTab.useTextarea
          ? () => editorRef.current?.formatSql?.()
          : undefined}
        onScreenshot={activeTab ? onScreenshot : undefined}
      />

      {activeTab && (
        <>
          <div className="w-px h-5 bg-text-primary/10 mx-1.5" />
          <div
            className="flex items-center gap-2 h-7 px-2 rounded-md text-[13px] min-w-0"
            style={colorHex ? { background: `color-mix(in srgb, ${colorHex} 22%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${colorHex} 55%, transparent)` } : undefined}
          >
            <EngineBadge engine={engine} size={18} dimmed={!isConnected} />
            <span className="font-medium truncate max-w-[260px]">{connectionName}</span>
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${isConnected ? "bg-success" : "bg-text-muted"}`}
              title={isConnected ? "Connected" : "Disconnected"}
            />
          </div>
        </>
      )}

      <div className="ml-auto flex items-center gap-0.5">
        {activeTab && (
          <>
            <button
              className="tool-btn pr-2.5"
              onClick={() => editorRef.current?.execute?.()}
              disabled={isExecuting}
              title="Run statement at cursor or selection (Ctrl+Enter)"
            >
              <PlayIcon size={16} className="text-success" />
              <span className="text-[13px]">Run</span>
            </button>
            <button
              className="tool-btn pr-2.5"
              onClick={() => (editorRef.current?.executeAll ?? editorRef.current?.execute)?.()}
              disabled={isExecuting}
              title="Run whole script (F5 / Ctrl+Shift+Enter)"
            >
              <PlayAllIcon size={16} className="text-success" />
              <span className="text-[13px]">Script</span>
            </button>
            <button
              className="tool-btn"
              onClick={() => editorRef.current?.explain?.()}
              disabled={isExecuting || !!activeTab.useTextarea}
              title="Explain execution plan"
            >
              <PlanIcon size={16} />
            </button>
            <button
              className="tool-btn"
              onClick={onCancelQuery}
              disabled={!isExecuting || !isConnected || isCancelling}
              title="Cancel running query"
            >
              <StopIcon size={15} className={isExecuting ? "text-error" : ""} />
            </button>
            {activeTx && (
              <TxToolbar status={activeTx} disabled={isExecuting || isEndingTx} onEnd={onEndTx} />
            )}
            <div className="w-px h-5 bg-text-primary/10 mx-1.5" />
          </>
        )}
        <button className="tool-btn pr-2.5" onClick={onNewConnection} title="New connection">
          <PlusIcon size={16} />
          <span className="text-[13px]">New Connection</span>
        </button>
        <button className="tool-btn" onClick={onOpenSettings} title="Settings">
          <SettingsIcon size={16} />
        </button>
      </div>
    </header>
  );
}

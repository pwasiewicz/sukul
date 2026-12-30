import { TxStatusItem } from "./TransactionControls";
import { QueryProgressLabel } from "../Results/QueryProgressLabel";
import { engineName } from "../ui/EngineBadge";
import { AlertIcon, CheckIcon, ChevronRightIcon } from "../ui/Icons";
import type { DatabaseEngine, EditorTab, QueryResult } from "../../types/database";
import type { OpenTxStatus } from "../../utils/transactions";

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function summarizeResults(results: QueryResult[]): string {
  if (results.length === 0) return "Done";
  if (results.length > 1) return `${results.length} statements`;
  const r = results[0];
  if (r.columns.length === 0) return `${r.row_count} row${r.row_count !== 1 ? "s" : ""} affected`;
  return `${r.row_count.toLocaleString()} row${r.row_count !== 1 ? "s" : ""}${r.truncated ? " (limit)" : ""}`;
}

interface StatusBarProps {
  activeTab: EditorTab | null;
  connectionName: string;
  engine: DatabaseEngine | undefined;
  colorHex: string | undefined;
  activeTx: OpenTxStatus | null;
  connectedCount: number;
}

/** Pasek statusu: karta, stan zapytania, transakcja, polaczenia. */
export function StatusBar({ activeTab, connectionName, engine, colorHex, activeTx, connectedCount }: StatusBarProps) {
  return (
    <footer className="h-7 flex items-center gap-3 px-3 text-[12px] text-text-secondary bg-bg-app shrink-0 select-none">
      <div className="flex items-center gap-1 min-w-0">
        {activeTab ? (
          <>
            <span className="truncate">{connectionName}</span>
            <ChevronRightIcon size={11} className="text-text-muted shrink-0" />
            <span className="truncate text-text-primary">{activeTab.title}</span>
          </>
        ) : (
          <span className="text-text-muted">No query tab open</span>
        )}
      </div>
      {activeTab && (
        <div className="flex items-center gap-1.5 min-w-0">
          {activeTab.isExecuting ? (
            <>
              <span className="w-3 h-3 border-[1.5px] border-accent border-t-transparent rounded-full animate-spin" />
              <span>Executing…</span>
              <QueryProgressLabel tabId={activeTab.id} className="text-text-muted" />
            </>
          ) : activeTab.queryError ? (
            <>
              <AlertIcon size={13} className="text-error" />
              <span className="text-error">
                {activeTab.queryResults?.length ? "Completed with errors" : "Query failed"}
              </span>
            </>
          ) : activeTab.queryResults ? (
            <>
              <CheckIcon size={13} className="text-success" />
              <span>{summarizeResults(activeTab.queryResults)}</span>
              <span className="text-text-muted">· {formatDuration(activeTab.totalExecutionTimeMs)}</span>
            </>
          ) : null}
        </div>
      )}
      {activeTx && <TxStatusItem status={activeTx} />}
      <div className="ml-auto flex items-center gap-4">
        {colorHex && <span className="w-2 h-2 rounded-full" style={{ backgroundColor: colorHex }} />}
        {engine && <span>{engineName(engine)}</span>}
        <span className="flex items-center gap-1.5">
          <span className={`w-1.5 h-1.5 rounded-full ${connectedCount > 0 ? "bg-success" : "bg-text-muted"}`} />
          {connectedCount} connected
        </span>
        <span>UTF-8</span>
      </div>
    </footer>
  );
}

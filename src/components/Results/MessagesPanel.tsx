import { memo } from "react";
import type { QueryResult, DbError } from "../../types/database";
import { formatError } from "../../utils/errors";

interface MessagesPanelProps {
  results: QueryResult[] | null;
  totalExecutionTimeMs: number;
  error: DbError | null;
  isLoading: boolean;
  onCancel?: () => void;
  isCancelling?: boolean;
}

export const MessagesPanel = memo(function MessagesPanel({
  results,
  totalExecutionTimeMs,
  error,
  isLoading,
  onCancel,
  isCancelling = false,
}: MessagesPanelProps) {
  if (isLoading) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-bg-tertiary gap-3">
        <span className="text-text-muted text-sm animate-pulse">Executing query...</span>
        {onCancel && (
          <button
            onClick={onCancel}
            disabled={isCancelling}
            className="px-3 py-1 text-xs bg-error/20 text-error border border-error/30 rounded hover:bg-error/30 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {isCancelling ? "Cancelling..." : "Cancel"}
          </button>
        )}
      </div>
    );
  }

  if (error) {
    return (
      <div className="h-full overflow-auto bg-bg-tertiary p-4">
        <pre className="text-error text-sm font-mono whitespace-pre-wrap leading-relaxed">
          {formatError(error)}
        </pre>
      </div>
    );
  }

  if (results && results.length > 0) {
    if (results.length === 1) {
      const r = results[0];
      const isDml = r.columns.length === 0 && r.row_count > 0;
      const label = isDml
        ? `${r.row_count} row${r.row_count !== 1 ? "s" : ""} affected`
        : `${r.row_count} row${r.row_count !== 1 ? "s" : ""} returned${r.truncated ? " (truncated to row limit)" : ""}`;
      return (
        <div className="h-full flex items-start bg-bg-tertiary p-4">
          <span className="text-success text-sm font-mono">
            Query executed successfully: {label} ({totalExecutionTimeMs}ms)
          </span>
        </div>
      );
    }

    return (
      <div className="h-full overflow-auto bg-bg-tertiary p-4 flex flex-col gap-1">
        <span className="text-success text-sm font-mono">
          {results.length} statements executed successfully ({totalExecutionTimeMs}ms)
        </span>
        {results.map((r, i) => {
          const isDml = r.columns.length === 0 && r.row_count > 0;
          const label = isDml
            ? `${r.row_count} row${r.row_count !== 1 ? "s" : ""} affected`
            : `${r.row_count} row${r.row_count !== 1 ? "s" : ""} returned${r.truncated ? " (truncated to row limit)" : ""}`;
          return (
            <span key={i} className="text-text-secondary text-xs font-mono ml-4">
              Statement {i + 1}: {label}
            </span>
          );
        })}
      </div>
    );
  }

  return (
    <div className="h-full flex items-center justify-center bg-bg-tertiary">
      <span className="text-text-muted text-sm">No messages</span>
    </div>
  );
});

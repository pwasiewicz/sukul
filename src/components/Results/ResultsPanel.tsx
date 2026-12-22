import { memo, useState, useEffect, useMemo, useRef, lazy, Suspense, type ReactNode } from "react";
import { guessSourceTables } from "../../utils/sqlLexer";
import { ListIcon, MessageIcon, PlanIcon, ChevronRightIcon } from "../ui/Icons";
import type { QueryResult, QueryMessage, DbError, ExplainResult, DatabaseEngine } from "../../types/database";
import { ResultsGrid } from "./ResultsGrid";
import { MessagesPanel } from "./MessagesPanel";
import { QueryProgressLabel } from "./QueryProgressLabel";

// Plan wykonania rzadko uzywany — osobny chunk, ladowany przy pierwszym EXPLAIN
const PlanViewer = lazy(() => import("./PlanViewer").then((m) => ({ default: m.PlanViewer })));

type BottomTab = "results" | "messages" | "plan";

interface ResultsPanelProps {
  results: QueryResult[] | null;
  messages?: QueryMessage[] | null;
  totalExecutionTimeMs: number;
  error: DbError | null;
  explainResult?: ExplainResult | null;
  /** Dwuklik na komunikacie z linia — przejscie do niej w edytorze */
  onGoToLine?: (line: number) => void;
  /** Uruchomiony SQL — do zgadniecia tabeli przy Copy as INSERT */
  executedSql?: string;
  engine?: DatabaseEngine;
  /** Id karty — czas i wiersze trwajacego zapytania */
  queryId?: string;
  isLoading: boolean;
  onCancel?: () => void;
  isCancelling?: boolean;
}

const MIN_SECTION_HEIGHT = 150;

export const ResultsPanel = memo(function ResultsPanel({
  results,
  messages = null,
  totalExecutionTimeMs,
  error,
  explainResult,
  onGoToLine,
  executedSql,
  engine,
  queryId,
  isLoading,
  onCancel,
  isCancelling = false,
}: ResultsPanelProps) {
  const sourceTables = useMemo(
    () => (results && executedSql ? guessSourceTables(executedSql, engine, results.length) : []),
    [results, executedSql, engine]
  );
  const [activeTab, setActiveTab] = useState<BottomTab>("results");
  const [collapsedSections, setCollapsedSections] = useState<Set<number>>(new Set());

  const prevResultsRef = useRef(results);
  const prevErrorRef = useRef(error);
  const prevExplainRef = useRef(explainResult);

  useEffect(() => {
    if (error && error !== prevErrorRef.current) {
      setActiveTab("messages");
    } else if (explainResult && explainResult !== prevExplainRef.current) {
      setActiveTab("plan");
    } else if (results && results !== prevResultsRef.current) {
      // Bez siatek (DML, PRINT, DDL) — od razu Messages, jak w SSMS
      const hasGrid = results.some((r) => r.columns.length > 0);
      setActiveTab(hasGrid || !messages?.length ? "results" : "messages");
      setCollapsedSections(new Set());
    }
    prevResultsRef.current = results;
    prevErrorRef.current = error;
    prevExplainRef.current = explainResult;
  }, [results, error, explainResult, messages]);

  const toggleSection = (index: number) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  // Count how many result sets have SELECT data (columns)
  const selectResults = results?.filter((r) => r.columns.length > 0) ?? [];
  const hasMultipleResults = (results?.length ?? 0) > 1;
  // Skrypt potrafi dac 100k komunikatow — skan raz na wynik, nie na kazdy render panelu
  const { hasErrorMessage, hasWarning } = useMemo(() => {
    const err = !!error || !!messages?.some((m) => m.kind === "error");
    return { hasErrorMessage: err, hasWarning: !err && !!messages?.some((m) => m.kind === "warning") };
  }, [messages, error]);

  return (
    <div className="h-full flex flex-col">
      <div className="h-10 flex items-center gap-1 px-2 border-b border-border shrink-0 select-none">
        <PanelTab active={activeTab === "results"} onClick={() => setActiveTab("results")} icon={<ListIcon size={14} />}>
          Results
          {selectResults.length > 1 && (
            <span className="ml-1.5 px-1.5 rounded-full bg-text-primary/10 text-[10px] text-text-secondary">
              {selectResults.length}
            </span>
          )}
        </PanelTab>
        <PanelTab active={activeTab === "messages"} onClick={() => setActiveTab("messages")} icon={<MessageIcon size={14} />}>
          Messages
          {hasErrorMessage && <span className="ml-1.5 w-1.5 h-1.5 rounded-full bg-error inline-block" />}
          {hasWarning && <span className="ml-1.5 w-1.5 h-1.5 rounded-full bg-warning inline-block" />}
        </PanelTab>
        <PanelTab active={activeTab === "plan"} onClick={() => setActiveTab("plan")} icon={<PlanIcon size={14} />}>
          Plan
          {explainResult && <span className="ml-1.5 w-1.5 h-1.5 rounded-full bg-accent inline-block" />}
        </PanelTab>
      </div>

      <div className="flex-1 overflow-hidden">
        {isLoading ? (
          <Executing queryId={queryId} onCancel={onCancel} isCancelling={isCancelling} />
        ) : activeTab === "results" ? (
          results && hasMultipleResults ? (
            <StackedResults
              results={results}
              sourceTables={sourceTables}
              engine={engine}
              collapsedSections={collapsedSections}
              onToggleSection={toggleSection}
            />
          ) : (
            <ResultsGrid
              result={results?.[0] ?? null}
              engine={engine}
              sourceTable={sourceTables[0] ?? null}
            />
          )
        ) : activeTab === "messages" ? (
          <MessagesPanel
            messages={messages}
            completed={results != null}
            engine={engine}
            onGoToLine={onGoToLine}
            totalExecutionTimeMs={totalExecutionTimeMs}
            error={error}
          />
        ) : (
          <Suspense fallback={null}>
            <PlanViewer
              plan={explainResult ?? null}
              engine={engine}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
});

function PanelTab({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`relative h-7 flex items-center gap-1.5 px-2.5 rounded-md text-[12.5px] cursor-pointer transition-colors
        ${active ? "text-text-primary font-medium" : "text-text-secondary hover:text-text-primary hover:bg-text-primary/5"}`}
    >
      <span className={active ? "text-accent" : "text-text-muted"}>{icon}</span>
      {children}
      {active && <span className="absolute left-2 right-2 -bottom-[7px] h-[2px] rounded-full bg-accent" />}
    </button>
  );
}

/** Trwajace zapytanie (takze EXPLAIN) — jedno dla wszystkich zakladek: czas, wiersze, Cancel */
function Executing({
  queryId,
  onCancel,
  isCancelling,
}: {
  queryId?: string;
  onCancel?: () => void;
  isCancelling: boolean;
}) {
  return (
    <div className="h-full flex flex-col items-center justify-center bg-bg-tertiary gap-3">
      <div className="w-6 h-6 border-2 border-accent border-t-transparent rounded-full animate-spin" />
      <span className="text-text-secondary text-sm">Executing query…</span>
      <QueryProgressLabel tabId={queryId} className="text-text-muted text-xs" />
      {onCancel && (
        <button
          onClick={onCancel}
          disabled={isCancelling}
          className="px-3 py-1 text-xs bg-error/15 text-error border border-error/30 rounded-md hover:bg-error/25 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {isCancelling ? "Cancelling..." : "Cancel"}
        </button>
      )}
    </div>
  );
}

// --- Stacked SSMS-style results ---

interface StackedResultsProps {
  results: QueryResult[];
  sourceTables: (string | null)[];
  engine?: DatabaseEngine;
  collapsedSections: Set<number>;
  onToggleSection: (index: number) => void;
}

function StackedResults({
  results,
  sourceTables,
  engine,
  collapsedSections,
  onToggleSection,
}: StackedResultsProps) {
  return (
    <div className="h-full flex flex-col overflow-auto">
      {results.map((result, i) => {
        const isCollapsed = collapsedSections.has(i);
        const isDml = result.columns.length === 0 && result.row_count > 0;
        const label = isDml
          ? `Statement ${i + 1} (${result.row_count} affected)`
          : `Result ${i + 1} (${result.row_count} row${result.row_count !== 1 ? "s" : ""})`;

        return (
          <div
            key={i}
            className={`flex flex-col overflow-hidden ${isCollapsed ? "shrink-0" : "shrink"}`}
            style={isCollapsed ? undefined : { flex: 1, minHeight: MIN_SECTION_HEIGHT }}
          >
            {/* Section header */}
            <button
              className="h-7 flex items-center gap-1.5 px-2 border-b border-border bg-bg-secondary text-text-secondary text-[12px] cursor-pointer hover:text-text-primary hover:bg-text-primary/5 transition-colors shrink-0 select-none w-full text-left"
              onClick={() => onToggleSection(i)}
            >
              <ChevronRightIcon size={13} className={`transition-transform duration-100 ${isCollapsed ? "" : "rotate-90"}`} />
              <span className="font-medium">{label}</span>
            </button>

            {/* Content */}
            {!isCollapsed && (
              <div className="flex-1 overflow-hidden">
                {isDml ? (
                  <div className="h-full flex items-start bg-bg-tertiary p-4">
                    <span className="text-success text-sm font-mono">
                      {result.row_count} row{result.row_count !== 1 ? "s" : ""} affected
                    </span>
                  </div>
                ) : (
                  <LazyMount>
                    <ResultsGrid
                      result={result}
                      engine={engine}
                      sourceTable={sourceTables[i] ?? null}
                    />
                  </LazyMount>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Montuje zawartosc dopiero, gdy sekcja zblizy sie do widoku (skrypt z setkami wynikow nie
 *  tworzy setek siatek naraz). Raz zamontowana zostaje — scroll i zaznaczenie nie gina. */
function LazyMount({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "300px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  return (
    <div ref={ref} className="h-full">
      {visible ? children : null}
    </div>
  );
}

import { lazy, Suspense, useEffect } from "react";
import type { CellPeek, ContentViewerState } from "./gridModel";

// Monaco tylko dla podgladu JSON/XML — osobny chunk
const ReadOnlyCodeViewer = lazy(() => import("../ReadOnlyCodeViewer"));

export function ExportProgress({ current, total }: { current: number; total: number }) {
  return (
    <div className="absolute inset-0 z-30 bg-bg-tertiary/80 flex items-center justify-center">
      <div className="flex flex-col items-center gap-2">
        <span className="text-text-primary text-sm">
          Exporting... {current}/{total} rows
        </span>
        <div className="w-48 h-1.5 bg-border rounded-full overflow-hidden">
          <div
            className="h-full bg-accent transition-all duration-100"
            style={{ width: `${(current / total) * 100}%` }}
          />
        </div>
      </div>
    </div>
  );
}

export function BusyOverlay({ message }: { message: string }) {
  return (
    <div className="absolute inset-0 z-30 bg-bg-tertiary/80 flex items-center justify-center gap-2">
      <div className="w-4 h-4 border-2 border-accent border-t-transparent rounded-full animate-spin" />
      <span className="text-text-primary text-sm">{message}</span>
    </div>
  );
}

/** Dymek z pelna wartoscia obcietej komorki; Escape albo klik poza nim zamyka. */
export function CellPeekPopup({ peek, onClose }: { peek: CellPeek; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    const onClick = (e: MouseEvent) => {
      const popup = document.getElementById("cell-peek-popup");
      if (popup && !popup.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, [onClose]);

  return (
    <div
      id="cell-peek-popup"
      className="popover fixed z-50 flex flex-col p-0!"
      style={{
        left: Math.min(peek.x, window.innerWidth - 420),
        top: Math.min(peek.y, window.innerHeight - 340),
        width: 400,
        maxHeight: 320,
      }}
    >
      <div className="flex items-center justify-between px-2 py-1 border-b border-border">
        <span className="text-[10px] text-text-muted truncate">{peek.colName}</span>
        <button
          onClick={onClose}
          className="text-text-muted hover:text-text-primary text-xs px-1 cursor-pointer"
        >
          ✕
        </button>
      </div>
      <textarea
        readOnly
        value={peek.text}
        className="flex-1 bg-bg-tertiary text-text-primary font-mono text-xs p-2 resize-none outline-none border-none"
        onFocus={(e) => e.currentTarget.select()}
      />
    </div>
  );
}

/** Podglad komorki JSON/XML w Monaco. */
export function ContentViewer({ viewer, onClose }: { viewer: ContentViewerState; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="bg-bg-secondary border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden" style={{ width: 700, height: 500 }}>
        <div className="flex items-center justify-between px-4 py-2 border-b border-border shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-text-primary">{viewer.language.toUpperCase()}</span>
            <span className="text-xs text-text-muted truncate max-w-[400px]">{viewer.colName}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                navigator.clipboard.writeText(viewer.content);
              }}
              className="text-text-muted hover:text-text-primary text-xs px-2 py-0.5 rounded hover:bg-bg-elevated cursor-pointer"
            >
              Copy
            </button>
            <button
              onClick={onClose}
              className="text-text-muted hover:text-text-primary text-sm px-1 cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-hidden">
          <Suspense fallback={null}>
            <ReadOnlyCodeViewer content={viewer.content} language={viewer.language} />
          </Suspense>
        </div>
      </div>
    </div>
  );
}

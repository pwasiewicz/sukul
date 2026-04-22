import { useState, useEffect, useCallback, useRef } from "react";

interface TopMenuProps {
  onOpenSql: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onFormatSql?: () => void;
  onScreenshot?: () => void;
}

export function TopMenu({ onOpenSql, onSave, onSaveAs, onFormatSql, onScreenshot }: TopMenuProps) {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpenMenu(null), []);

  useEffect(() => {
    if (!openMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        close();
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onClick);
    };
  }, [openMenu, close]);

  return (
    <div ref={menuRef} className="relative flex items-center">
      <button
        onClick={() => setOpenMenu(openMenu === "file" ? null : "file")}
        className={`px-2.5 py-1 text-xs rounded cursor-pointer transition-colors
          ${openMenu === "file" ? "bg-bg-elevated text-text-primary" : "text-text-secondary hover:bg-bg-elevated hover:text-text-primary"}`}
      >
        File
      </button>

      {openMenu === "file" && (
        <div className="absolute top-full left-0 mt-0.5 min-w-[200px] bg-bg-secondary border border-border rounded shadow-lg z-50">
          <button
            onClick={(e) => {
              e.stopPropagation();
              close();
              onOpenSql();
            }}
            className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-text-primary hover:bg-bg-elevated transition-colors cursor-pointer"
          >
            <span>Open SQL</span>
            <span className="text-text-muted ml-4">Ctrl+O</span>
          </button>
          <div className="border-t border-border my-0.5" />
          <button
            onClick={(e) => {
              e.stopPropagation();
              close();
              onSave();
            }}
            className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-text-primary hover:bg-bg-elevated transition-colors cursor-pointer"
          >
            <span>Save</span>
            <span className="text-text-muted ml-4">Ctrl+S</span>
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              close();
              onSaveAs();
            }}
            className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-text-primary hover:bg-bg-elevated transition-colors cursor-pointer"
          >
            <span>Save As</span>
            <span className="text-text-muted ml-4">Ctrl+Shift+S</span>
          </button>
          {onFormatSql && (
            <>
              <div className="border-t border-border my-0.5" />
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  close();
                  onFormatSql();
                }}
                className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-text-primary hover:bg-bg-elevated transition-colors cursor-pointer"
              >
                <span>Format SQL</span>
                <span className="text-text-muted ml-4">Shift+Alt+F</span>
              </button>
            </>
          )}
          {onScreenshot && (
            <>
              <div className="border-t border-border my-0.5" />
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  close();
                  onScreenshot();
                }}
                className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-text-primary hover:bg-bg-elevated transition-colors cursor-pointer"
              >
                <span>Screenshot</span>
                <span className="text-text-muted ml-4">Ctrl+Shift+X</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

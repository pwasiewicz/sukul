import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { CameraIcon, ChevronDownIcon, FileIcon, FilePlusIcon, FormatIcon, SaveIcon } from "../ui/Icons";

interface TopMenuProps {
  onNewSql: () => void;
  onOpenSql: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onFormatSql?: () => void;
  onScreenshot?: () => void;
}

export function TopMenu({ onNewSql, onOpenSql, onSave, onSaveAs, onFormatSql, onScreenshot }: TopMenuProps) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onClick);
    };
  }, [open, close]);

  const item = (label: string, shortcut: string, icon: ReactNode, action: () => void) => (
    <button
      onClick={(e) => {
        e.stopPropagation();
        close();
        action();
      }}
      className="menu-item"
    >
      <span className="flex items-center gap-2">
        <span className="w-4 flex justify-center opacity-80">{icon}</span>
        {label}
      </span>
      <span className="menu-shortcut">{shortcut}</span>
    </button>
  );

  return (
    <div ref={menuRef} className="relative flex items-center">
      <button
        onClick={() => setOpen((v) => !v)}
        data-active={open}
        className="tool-btn text-[13px]"
      >
        File
        <ChevronDownIcon size={12} />
      </button>

      {open && (
        <div className="popover absolute top-full left-0 mt-1.5 min-w-[240px] z-50">
          {item("New SQL", "Ctrl+T", <FilePlusIcon size={14} />, onNewSql)}
          {item("Open SQL…", "Ctrl+O", <FileIcon size={14} />, onOpenSql)}
          <div className="menu-separator" />
          {item("Save", "Ctrl+S", <SaveIcon size={14} />, onSave)}
          {item("Save As…", "Ctrl+Shift+S", null, onSaveAs)}
          {onFormatSql && (
            <>
              <div className="menu-separator" />
              {item("Format SQL", "Shift+Alt+F", <FormatIcon size={14} />, onFormatSql)}
            </>
          )}
          {onScreenshot && (
            <>
              <div className="menu-separator" />
              {item("Screenshot to Clipboard", "Ctrl+Shift+X", <CameraIcon size={14} />, onScreenshot)}
            </>
          )}
        </div>
      )}
    </div>
  );
}

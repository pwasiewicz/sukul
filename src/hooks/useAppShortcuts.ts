import { useEffect, useRef } from "react";

export interface AppShortcutActions {
  closeTab: () => void;
  toggleSearch: () => void;
  newSql: () => void;
  openSql: () => void;
  saveAs: () => void;
  save: () => void;
  screenshot: () => void;
  toggleSidebar: () => void;
  /** false = nie ma na co przelaczyc (zdarzenie idzie dalej) */
  cycleTab: (backwards: boolean) => boolean;
}

/** Globalne skroty: Ctrl+W/T/N/O/S, Ctrl+Shift+S/X, Alt+1, Ctrl+Tab. */
export function useAppShortcuts(actions: AppShortcutActions) {
  // Listener rejestrowany raz; obsluga przez ref z najnowszymi kartami/handlerami (wczesniej efekt
  // zdejmowal i zakladal listener przy kazdej zmianie kart i aktywnej karty)
  const onKeyDownRef = useRef<(e: KeyboardEvent) => void>(() => {});
  onKeyDownRef.current = (e: KeyboardEvent) => {
    if (e.ctrlKey && e.key === "w") {
      e.preventDefault();
      actions.closeTab();
    }
    if (e.ctrlKey && !e.shiftKey && e.key === "t") {
      e.preventDefault();
      actions.toggleSearch();
    }
    if (e.ctrlKey && !e.shiftKey && e.key === "n") {
      e.preventDefault();
      actions.newSql();
    }
    if (e.ctrlKey && e.key === "o") {
      e.preventDefault();
      actions.openSql();
    }
    if (e.ctrlKey && e.shiftKey && e.key === "S") {
      e.preventDefault();
      actions.saveAs();
    }
    if (e.ctrlKey && !e.shiftKey && e.key === "s") {
      e.preventDefault();
      actions.save();
    }
    if (e.ctrlKey && e.shiftKey && e.key === "X") {
      e.preventDefault();
      actions.screenshot();
    }
    if (e.altKey && e.key === "1") {
      e.preventDefault();
      actions.toggleSidebar();
    }
    if (e.ctrlKey && e.key === "Tab") {
      if (actions.cycleTab(e.shiftKey)) e.preventDefault();
    }
  };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => onKeyDownRef.current(e);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}

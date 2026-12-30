import { useCallback, useRef, useState } from "react";

// Resize paneli: w trakcie przeciagania styl ustawiany bezposrednio w DOM (bez re-renderu calego
// layoutu na kazdy ruch myszy), stan React zapisywany raz — przy puszczeniu.

/** Szerokosc panelu bocznego w px. */
export function useSidebarResize(initial: number) {
  const [sidebarWidth, setSidebarWidth] = useState(initial);
  const sidebarRef = useRef<HTMLDivElement>(null);

  const startSidebarResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const el = sidebarRef.current;
      if (!el) return;
      const startX = e.clientX;
      const startWidth = sidebarWidth;
      let width = startWidth;

      const onMouseMove = (e: MouseEvent) => {
        width = Math.max(200, Math.min(600, startWidth + e.clientX - startX));
        el.style.width = `${width}px`;
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        setSidebarWidth(width);
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    },
    [sidebarWidth]
  );

  return { sidebarWidth, sidebarRef, startSidebarResize };
}

/** Wysokosc edytora w % obszaru roboczego. */
export function useEditorResize(initial: number) {
  const [editorHeight, setEditorHeight] = useState(initial);
  const editorPaneRef = useRef<HTMLDivElement>(null);

  const startEditorResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const container = (e.target as HTMLElement).parentElement;
      const el = editorPaneRef.current;
      if (!container || !el) return;
      const rect = container.getBoundingClientRect();
      const startY = e.clientY;
      const startPct = editorHeight;
      let pct = startPct;

      const onMouseMove = (e: MouseEvent) => {
        const deltaPct = ((e.clientY - startY) / rect.height) * 100;
        pct = Math.max(15, Math.min(85, startPct + deltaPct));
        el.style.height = `${pct}%`;
      };
      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        setEditorHeight(pct);
      };
      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    },
    [editorHeight]
  );

  return { editorHeight, editorPaneRef, startEditorResize };
}

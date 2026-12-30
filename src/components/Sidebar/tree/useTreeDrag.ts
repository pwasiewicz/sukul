import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { DbTreeNode, WorkspaceItem } from "../../../types/database";
import { isDescendantOf } from "../../../utils/workspace";

// Custom mouse-based DnD state (HTML5 DnD doesn't work in WebView2)
interface DragState {
  workspaceId: string;
  startY: number;
  isDragging: boolean; // true after moving 5px threshold
}

interface UseTreeDragOptions {
  workspaceItems: WorkspaceItem[];
  treeContainerRef: RefObject<HTMLDivElement | null>;
  onMoveItem: (itemId: string, targetFolderId: string | null) => void;
}

/** Przeciaganie folderow i polaczen w drzewie workspace. */
export function useTreeDrag({ workspaceItems, treeContainerRef, onMoveItem }: UseTreeDragOptions) {
  const [dropTargetId, setDropTargetId] = useState<string | null>(null); // folder id or "__root__"
  const dragRef = useRef<DragState | null>(null);

  // Custom mouse-based DnD: mousemove + mouseup listeners (on document)
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag) return;

      // Activate drag after 5px threshold
      if (!drag.isDragging && Math.abs(e.clientY - drag.startY) > 5) {
        drag.isDragging = true;
        const style = document.createElement("style");
        style.id = "drag-cursor";
        style.textContent = "* { cursor: move !important; }";
        document.head.appendChild(style);
      }
      if (!drag.isDragging) return;

      // Find which tree node element is under cursor
      const el = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
      const row = el?.closest("[data-ws-id]") as HTMLElement | null;

      if (row) {
        const nodeType = row.dataset.nodeType;
        if (nodeType === "folder") {
          setDropTargetId(row.dataset.wsId!);
        } else {
          setDropTargetId("__root__");
        }
      } else if (treeContainerRef.current?.contains(el)) {
        setDropTargetId("__root__");
      } else {
        setDropTargetId(null);
      }
    };

    const onMouseUp = () => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      document.getElementById("drag-cursor")?.remove();

      if (!drag.isDragging) {
        setDropTargetId(null);
        return;
      }

      const targetFolderId = dropTargetId === "__root__" ? null : dropTargetId;

      setDropTargetId(null);

      if (targetFolderId === null && dropTargetId !== "__root__") return; // dropped outside tree
      if (targetFolderId === drag.workspaceId) return; // can't drop into self
      if (targetFolderId && isDescendantOf(workspaceItems, drag.workspaceId, targetFolderId)) return;

      onMoveItem(drag.workspaceId, targetFolderId);
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    return () => {
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };
  }, [dropTargetId, workspaceItems, onMoveItem, treeContainerRef]);

  const handleMouseDown = useCallback((e: React.MouseEvent, node: DbTreeNode) => {
    if (e.button !== 0) return; // left click only
    if (node.type !== "folder" && node.type !== "server") return;
    if (!node.meta?.workspaceId) return;

    dragRef.current = {
      workspaceId: node.meta.workspaceId,
      startY: e.clientY,
      isDragging: false,
    };
  }, []);

  return { dragRef, dropTargetId, handleMouseDown };
}

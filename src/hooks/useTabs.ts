import { useCallback, useEffect, useMemo, useState } from "react";
import type { EditorTab, Workspace } from "../types/database";
import { findWorkspaceItem } from "../utils/workspace";
import { onDatabaseRenamed } from "../utils/databaseEvents";

interface UseTabsOptions {
  workspace: Workspace;
  activeConnections: Map<string, string>;
  onActiveConnectionChange: (runtimeId: string) => void;
}

interface CreateTabOptions {
  sql?: string;
  title?: string;
  isLargeFile?: boolean;
  useTextarea?: boolean;
  initialDatabase?: string;
  isExecuting?: boolean;
}

export function useTabs({ workspace, activeConnections, onActiveConnectionChange }: UseTabsOptions) {
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );

  const createTab = useCallback(
    (workspaceId: string, options: CreateTabOptions = {}) => {
      const {
        sql = "SELECT 1;",
        title: customTitle,
        isLargeFile = false,
        useTextarea = false,
        initialDatabase,
        isExecuting = false,
      } = options;

      const item = findWorkspaceItem(workspace.items, workspaceId);
      const title = customTitle ?? (item?.kind === "Connection" ? item.config.display_name : "Query");

      const tab: EditorTab = {
        id: crypto.randomUUID(),
        workspaceId,
        title,
        sqlContent: sql,
        queryResults: null,
        queryError: null,
        queryMessages: null,
        explainResult: null,
        totalExecutionTimeMs: 0,
        isExecuting,
        isLargeFile,
        useTextarea,
        initialDatabase,
      };
      setTabs((prev) => [...prev, tab]);
      setActiveTabId(tab.id);
      const runtimeId = activeConnections.get(workspaceId);
      if (runtimeId) onActiveConnectionChange(runtimeId);
      return tab.id;
    },
    [workspace.items, activeConnections, onActiveConnectionChange]
  );

  const updateTab = useCallback((tabId: string, patch: Partial<EditorTab>) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, ...patch } : t)));
  }, []);

  // Po zmianie nazwy bazy: karty polaczenia ustawione na stara nazwe przechodza na nowa
  // (subskrypcja zdarzenia zewnetrznego, nie synchronizacja stanu)
  useEffect(
    () =>
      onDatabaseRenamed(({ workspaceId, from, to }) => {
        setTabs((prev) => renameTabsDatabase(prev, workspaceId, from, to));
      }),
    []
  );

  const closeTab = useCallback(
    (tabId: string) => {
      setTabs((prev) => {
        const next = prev.filter((t) => t.id !== tabId);
        if (activeTabId === tabId) {
          const idx = prev.findIndex((t) => t.id === tabId);
          const newActive = next[Math.min(idx, next.length - 1)]?.id ?? null;
          setActiveTabId(newActive);
        }
        return next;
      });
    },
    [activeTabId]
  );

  return {
    tabs,
    setTabs,
    activeTabId,
    setActiveTabId,
    activeTab,
    createTab,
    updateTab,
    closeTab,
  };
}

/** Karty polaczenia `workspaceId` ustawione na baze `from` dostaja `to`; bez zmian = ta sama tablica. */
export function renameTabsDatabase(tabs: EditorTab[], workspaceId: string, from: string, to: string): EditorTab[] {
  const hit = (t: EditorTab) => t.workspaceId === workspaceId && t.initialDatabase === from;
  return tabs.some(hit) ? tabs.map((t) => (hit(t) ? { ...t, initialDatabase: to } : t)) : tabs;
}

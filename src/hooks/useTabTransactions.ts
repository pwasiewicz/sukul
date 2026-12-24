import { useCallback, useEffect, useState, type RefObject } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { endTransaction, getTransactionStatus } from "../api/tauri";
import type { EditorTab, EndTransactionResult, TxStatus } from "../types/database";
import { formatError } from "../utils/errors";
import {
  closeTabChoice,
  COMMIT_LABEL,
  endTxFeedback,
  openTx,
  ROLLBACK_LABEL,
  tabsWithOpenTx,
  TX_DIALOG_TITLE,
  txDropPrompt,
} from "../utils/transactions";
import { onTabSessionsEnded } from "../utils/sessionEvents";
import { useToast } from "../components/ToastHost";
import { useTauriCommand } from "./useTauriCommand";

interface Options {
  /** Najnowsze karty / polaczenia przez ref: callbacki stabilne (memo SqlEditor, listener okna) */
  tabsRef: RefObject<EditorTab[]>;
  activeConnectionsRef: RefObject<Map<string, string>>;
  updateTab: (tabId: string, patch: Partial<EditorTab>) => void;
}

/** Pytanie "rolls back" przed zamknieciem sesji kart z otwarta transakcja. true = mozna dalej. */
async function confirmRollback(tabs: EditorTab[], action: string, okLabel: string): Promise<boolean> {
  if (tabs.length === 0) return true;
  return ask(txDropPrompt(tabs, action), { title: TX_DIALOG_TITLE, kind: "warning", okLabel, cancelLabel: "Cancel" });
}

/**
 * Transakcje kart: stan z wynikow zapytan, Commit/Rollback, pytania przed zamknieciem karty,
 * rozlaczeniem (takze zmiana ustawien polaczenia) i zamknieciem okna.
 */
export function useTabTransactions({ tabsRef, activeConnectionsRef, updateTab }: Options) {
  const { showToast } = useToast();
  const { run, runSilent } = useTauriCommand();
  const [isEndingTx, setIsEndingTx] = useState(false);

  /** Latka stanu karty z wyniku zapytania; null/undefined = stan nieznany — zostaje poprzedni
   *  (bezpieczniej pokazac transakcje, ktorej moze nie byc, niz ukryc otwarta). */
  const txPatch = useCallback(
    (tabId: string, status: TxStatus | null | undefined, connectionId?: string): Pick<EditorTab, "tx"> | object => {
      if (!status) return {};
      const workspaceId = tabsRef.current.find((t) => t.id === tabId)?.workspaceId;
      const runtimeId = connectionId ?? (workspaceId ? activeConnectionsRef.current.get(workspaceId) : undefined);
      return runtimeId ? { tx: { status, connectionId: runtimeId } } : {};
    },
    [tabsRef, activeConnectionsRef]
  );

  /** Po bledzie polaczenia w zapytaniu (Stop = KILL na MSSQL, zerwanie) transakcja mogla przepasc. */
  const refreshTx = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || !openTx(tab, activeConnectionsRef.current)) return;
      const runtimeId = activeConnectionsRef.current.get(tab.workspaceId);
      if (!runtimeId) return;
      try {
        const status = await runSilent("getTransactionStatus", () => getTransactionStatus(runtimeId, tabId));
        // Nowe zapytanie w miedzyczasie samo ustali stan
        const current = tabsRef.current.find((t) => t.id === tabId);
        if (status && current && !current.isExecuting) updateTab(tabId, { tx: { status, connectionId: runtimeId } });
      } catch {
        // Stan zostaje — Commit i tak powie, jesli transakcji juz nie ma
      }
    },
    [tabsRef, activeConnectionsRef, runSilent, updateTab]
  );

  /** COMMIT/ROLLBACK w sesji karty. true = transakcji juz nie ma (zakonczona albo nie bylo czego konczyc). */
  const endTx = useCallback(
    async (tab: EditorTab, commit: boolean): Promise<boolean> => {
      const runtimeId = activeConnectionsRef.current.get(tab.workspaceId);
      if (!runtimeId) return true;
      let res: EndTransactionResult;
      try {
        res = await run("endTransaction", () => endTransaction(runtimeId, tab.id, commit));
      } catch {
        // Blad polaczenia (toast z run) — wynik COMMIT nieznany, stan karty bez zmian
        return false;
      }
      updateTab(tab.id, { tx: { status: res.status, connectionId: runtimeId } });
      const feedback = endTxFeedback(commit, res, res.error ? formatError(res.error) : undefined);
      showToast(feedback.text, feedback.kind, feedback.kind === "success" ? undefined : 8000);
      return res.status === "idle" && (res.outcome === "done" || res.outcome === "no_transaction");
    },
    [activeConnectionsRef, run, updateTab, showToast]
  );

  /** Przyciski Commit/Rollback w pasku (aktywna karta). */
  const handleEndTx = useCallback(
    async (tab: EditorTab | null | undefined, commit: boolean) => {
      if (!tab) return;
      setIsEndingTx(true);
      try {
        await endTx(tab, commit);
      } finally {
        setIsEndingTx(false);
      }
    },
    [endTx]
  );

  /** Przed zamknieciem sesji polaczen (rozlaczenie, usuniecie, zmiana ustawien): otwarte transakcje
   *  zostana wycofane. `action` konczy zdanie "... rolls it back", np. "Disconnecting". */
  const confirmDropTransactions = useCallback(
    (workspaceIds: string[], action = "Disconnecting") =>
      confirmRollback(
        tabsWithOpenTx(tabsRef.current, activeConnectionsRef.current, new Set(workspaceIds)),
        action,
        "Roll back and continue"
      ),
    [tabsRef, activeConnectionsRef]
  );

  /** Zamkniecie karty z otwarta transakcja: Commit / Roll back / Cancel. false = karta zostaje. */
  const settleTabTransaction = useCallback(
    async (tab: EditorTab): Promise<boolean> => {
      const status = openTx(tab, activeConnectionsRef.current);
      if (!status) return true;
      if (tab.isExecuting || status === "failed") {
        // W trakcie zapytania COMMIT czekalby na jego koniec; przerwanej transakcji nie da sie zatwierdzic
        return ask(
          tab.isExecuting
            ? `"${tab.title}" has an open transaction and a running query.\n\nClosing cancels the query and rolls the transaction back.`
            : `"${tab.title}" has a transaction aborted by an error.\n\nClosing rolls it back.`,
          { title: TX_DIALOG_TITLE, kind: "warning", okLabel: "Roll back and close", cancelLabel: "Cancel" }
        );
      }
      const answer = await message(
        `"${tab.title}" has an open transaction with uncommitted changes.\n\nCommit or roll it back before closing the tab?`,
        {
          title: TX_DIALOG_TITLE,
          kind: "warning",
          buttons: { yes: COMMIT_LABEL, no: ROLLBACK_LABEL, cancel: "Cancel" },
        }
      );
      const choice = closeTabChoice(answer);
      if (choice === "cancel") return false;
      return endTx(tab, choice === "commit");
    },
    [activeConnectionsRef, endTx]
  );

  // Zamkniecie okna: serwer wycofa otwarte transakcje — pytamy jak przy rozlaczeniu
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    getCurrentWindow()
      .onCloseRequested(async (event) => {
        const pending = tabsWithOpenTx(tabsRef.current, activeConnectionsRef.current);
        if (!(await confirmRollback(pending, "Exiting", "Roll back and exit"))) event.preventDefault();
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((e) => console.error("onCloseRequested failed:", e));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [tabsRef, activeConnectionsRef]);

  // Sesja karty zakonczona/przerwana z monitora aktywnosci: transakcja mogla przepasc albo przejsc w failed
  useEffect(() => onTabSessionsEnded(({ tabs }) => tabs.forEach((tabId) => void refreshTx(tabId))), [refreshTx]);

  return {
    isEndingTx,
    txPatch,
    refreshTx,
    handleEndTx,
    confirmDropTransactions,
    settleTabTransaction,
  };
}

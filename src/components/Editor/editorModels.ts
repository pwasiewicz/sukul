// Modele Monaco per karta (tresc, historia undo, kursor/scroll zyja w modelu, nie w stanie React).
// Bez importu monaco w runtime — AppLayout moze zwalniac modele bez wciagania Monaco do chunku startowego.
import type * as monacoNs from "monaco-editor";

let monacoRef: typeof monacoNs | null = null;

/** Wolane przez SqlEditor (beforeMount), zanim powstanie pierwszy model. */
export function registerMonaco(monaco: typeof monacoNs) {
  monacoRef = monaco;
}

/** Sciezka modelu karty (prop `path` w @monaco-editor/react). */
export function tabModelPath(tabId: string): string {
  return `inmemory://tab/${tabId}.sql`;
}

/** Zwalnia model zamknietej karty. Z opoznieniem: edytor najpierw przelacza sie na inna karte. */
export function disposeTabModel(tabId: string) {
  const monaco = monacoRef;
  if (!monaco) return;
  window.setTimeout(() => {
    monaco.editor.getModel(monaco.Uri.parse(tabModelPath(tabId)))?.dispose();
  }, 0);
}

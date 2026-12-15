// Monaco z lokalnego bundla zamiast z CDN (domyslne zachowanie @monaco-editor/react):
// edytor dziala offline, a aplikacja nie wykonuje JS z zewnetrznego serwera (CSP).
import * as monaco from "./monacoSlim";
import { loader } from "@monaco-editor/react";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    return label === "json" ? new JsonWorker() : new EditorWorker();
  },
};

loader.config({ monaco: monaco as unknown as typeof import("monaco-editor") });

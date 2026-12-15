// Monaco w osobnym chunku: ladowany dopiero przy otwarciu podgladu JSON/XML.
import "../../monacoSetup";
import { useCallback } from "react";
import Editor from "@monaco-editor/react";
import type * as monacoNs from "monaco-editor";
import { useTheme } from "../../hooks/useTheme";
import { registerCustomThemes } from "../../themes/monacoThemes";

export default function ReadOnlyCodeViewer({ content, language }: { content: string; language: "json" | "xml" }) {
  const { monacoTheme } = useTheme();
  const handleBeforeMount = useCallback((monaco: typeof monacoNs) => registerCustomThemes(monaco), []);
  return (
    <Editor
      defaultValue={content}
      language={language}
      theme={monacoTheme}
      beforeMount={handleBeforeMount}
      options={{
        readOnly: true,
        minimap: { enabled: false },
        fontSize: 13,
        folding: true,
        automaticLayout: true,
        scrollBeyondLastLine: false,
        lineNumbers: "on",
        renderWhitespace: "selection",
        wordWrap: "on",
      }}
    />
  );
}

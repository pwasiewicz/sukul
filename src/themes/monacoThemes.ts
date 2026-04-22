import type { editor } from "monaco-editor";

interface MonacoThemeEntry {
  id: string;
  label: string;
  definition?: editor.IStandaloneThemeData;
}

export const MONACO_THEMES: MonacoThemeEntry[] = [
  // Built-in (no definition needed)
  { id: "vs-dark", label: "VS Dark" },
  { id: "vs", label: "VS Light" },
  { id: "hc-black", label: "High Contrast Dark" },
  { id: "hc-light", label: "High Contrast Light" },
  // Custom themes
  {
    id: "dracula",
    label: "Dracula",
    definition: {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6272a4", fontStyle: "italic" },
        { token: "keyword", foreground: "ff79c6" },
        { token: "string", foreground: "f1fa8c" },
        { token: "number", foreground: "bd93f9" },
        { token: "type", foreground: "8be9fd", fontStyle: "italic" },
        { token: "identifier", foreground: "f8f8f2" },
        { token: "operator", foreground: "ff79c6" },
        { token: "delimiter", foreground: "f8f8f2" },
        { token: "predefined.sql", foreground: "50fa7b" },
      ],
      colors: {
        "editor.background": "#282a36",
        "editor.foreground": "#f8f8f2",
        "editor.lineHighlightBackground": "#44475a",
        "editor.selectionBackground": "#44475a",
        "editorCursor.foreground": "#f8f8f2",
        "editorLineNumber.foreground": "#6272a4",
        "editorLineNumber.activeForeground": "#f8f8f2",
      },
    },
  },
  {
    id: "one-dark-pro",
    label: "One Dark Pro",
    definition: {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "5c6370", fontStyle: "italic" },
        { token: "keyword", foreground: "c678dd" },
        { token: "string", foreground: "98c379" },
        { token: "number", foreground: "d19a66" },
        { token: "type", foreground: "e5c07b" },
        { token: "identifier", foreground: "e06c75" },
        { token: "operator", foreground: "56b6c2" },
        { token: "delimiter", foreground: "abb2bf" },
        { token: "predefined.sql", foreground: "61afef" },
      ],
      colors: {
        "editor.background": "#282c34",
        "editor.foreground": "#abb2bf",
        "editor.lineHighlightBackground": "#2c313c",
        "editor.selectionBackground": "#3e4451",
        "editorCursor.foreground": "#528bff",
        "editorLineNumber.foreground": "#495162",
        "editorLineNumber.activeForeground": "#abb2bf",
      },
    },
  },
  {
    id: "monokai",
    label: "Monokai",
    definition: {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "75715e", fontStyle: "italic" },
        { token: "keyword", foreground: "f92672" },
        { token: "string", foreground: "e6db74" },
        { token: "number", foreground: "ae81ff" },
        { token: "type", foreground: "66d9ef", fontStyle: "italic" },
        { token: "identifier", foreground: "f8f8f2" },
        { token: "operator", foreground: "f92672" },
        { token: "delimiter", foreground: "f8f8f2" },
        { token: "predefined.sql", foreground: "a6e22e" },
      ],
      colors: {
        "editor.background": "#272822",
        "editor.foreground": "#f8f8f2",
        "editor.lineHighlightBackground": "#3e3d32",
        "editor.selectionBackground": "#49483e",
        "editorCursor.foreground": "#f8f8f0",
        "editorLineNumber.foreground": "#90908a",
        "editorLineNumber.activeForeground": "#f8f8f2",
      },
    },
  },
  {
    id: "github-light",
    label: "GitHub Light",
    definition: {
      base: "vs",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6a737d", fontStyle: "italic" },
        { token: "keyword", foreground: "d73a49" },
        { token: "string", foreground: "032f62" },
        { token: "number", foreground: "005cc5" },
        { token: "type", foreground: "6f42c1" },
        { token: "identifier", foreground: "24292e" },
        { token: "operator", foreground: "d73a49" },
        { token: "delimiter", foreground: "24292e" },
        { token: "predefined.sql", foreground: "22863a" },
      ],
      colors: {
        "editor.background": "#ffffff",
        "editor.foreground": "#24292e",
        "editor.lineHighlightBackground": "#f6f8fa",
        "editor.selectionBackground": "#c8c8fa",
        "editorCursor.foreground": "#24292e",
        "editorLineNumber.foreground": "#959da5",
        "editorLineNumber.activeForeground": "#24292e",
      },
    },
  },
  {
    id: "github-dark",
    label: "GitHub Dark",
    definition: {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "8b949e", fontStyle: "italic" },
        { token: "keyword", foreground: "ff7b72" },
        { token: "string", foreground: "a5d6ff" },
        { token: "number", foreground: "79c0ff" },
        { token: "type", foreground: "d2a8ff" },
        { token: "identifier", foreground: "c9d1d9" },
        { token: "operator", foreground: "ff7b72" },
        { token: "delimiter", foreground: "c9d1d9" },
        { token: "predefined.sql", foreground: "7ee787" },
      ],
      colors: {
        "editor.background": "#0d1117",
        "editor.foreground": "#c9d1d9",
        "editor.lineHighlightBackground": "#161b22",
        "editor.selectionBackground": "#264f78",
        "editorCursor.foreground": "#c9d1d9",
        "editorLineNumber.foreground": "#484f58",
        "editorLineNumber.activeForeground": "#c9d1d9",
      },
    },
  },
];

let registered = false;

export function registerCustomThemes(monaco: typeof import("monaco-editor")) {
  if (registered) return;
  registered = true;
  for (const theme of MONACO_THEMES) {
    if (theme.definition) {
      monaco.editor.defineTheme(theme.id, theme.definition);
    }
  }
}

import { createContext, useContext, useState, useEffect, useCallback, createElement, type ReactNode } from "react";

export type ThemeName = "mocha" | "latte" | "gray";

const DEFAULT_MONACO: Record<ThemeName, string> = {
  mocha: "vs-dark",
  latte: "vs",
  gray: "vs-dark",
};

interface ThemeContextValue {
  theme: ThemeName;
  setTheme: (t: ThemeName) => void;
  monacoTheme: string;
  setMonacoTheme: (t: string) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: "mocha",
  setTheme: () => {},
  monacoTheme: "vs-dark",
  setMonacoTheme: () => {},
});

const LS_THEME = "sukul-theme";
const LS_MONACO = "sukul-monaco-theme";
const LS_MONACO_CUSTOM = "sukul-monaco-custom"; // flag: user picked Monaco theme manually

function readTheme(): ThemeName {
  const v = localStorage.getItem(LS_THEME);
  if (v === "mocha" || v === "latte" || v === "gray") return v;
  return "mocha";
}

function readMonacoTheme(uiTheme: ThemeName): string {
  const v = localStorage.getItem(LS_MONACO);
  return v ?? DEFAULT_MONACO[uiTheme];
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeName>(readTheme);
  const [monacoTheme, setMonacoThemeState] = useState<string>(() => readMonacoTheme(readTheme()));

  // Apply data-theme attribute on mount + changes
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const setTheme = useCallback((t: ThemeName) => {
    setThemeState(t);
    localStorage.setItem(LS_THEME, t);
    document.documentElement.dataset.theme = t;

    // Auto-sync Monaco theme unless user explicitly picked one
    if (!localStorage.getItem(LS_MONACO_CUSTOM)) {
      const newMonaco = DEFAULT_MONACO[t];
      setMonacoThemeState(newMonaco);
      localStorage.setItem(LS_MONACO, newMonaco);
    }
  }, []);

  const setMonacoTheme = useCallback((t: string) => {
    setMonacoThemeState(t);
    localStorage.setItem(LS_MONACO, t);
    localStorage.setItem(LS_MONACO_CUSTOM, "1");
  }, []);

  return createElement(
    ThemeContext.Provider,
    { value: { theme, setTheme, monacoTheme, setMonacoTheme } },
    children,
  );
}

export function useTheme() {
  return useContext(ThemeContext);
}

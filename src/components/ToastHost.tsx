import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Toast, ToastKind } from "../types/ui";

interface ToastContextValue {
  showToast: (message: string, kind?: ToastKind, durationMs?: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null);
  const [isClosing, setIsClosing] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const throttleRef = useRef<Map<string, number>>(new Map());

  const showToast = useCallback(
    (message: string, kind: ToastKind = "info", durationMs = 2000) => {
      const key = `${kind}:${message}`;
      const now = Date.now();
      const last = throttleRef.current.get(key) ?? 0;
      if (now - last < 1500) return;
      throttleRef.current.set(key, now);

      setToast({ message, kind });
      setIsClosing(false);
      if (timerRef.current) clearTimeout(timerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      const closeDelay = Math.max(0, durationMs - 200);
      closeTimerRef.current = setTimeout(() => setIsClosing(true), closeDelay);
      timerRef.current = setTimeout(() => {
        setToast(null);
        setIsClosing(false);
      }, durationMs);
    },
    []
  );

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      {toast && (
        <div
          className={`fixed top-3 right-3 z-[60] px-4 py-2 text-xs font-medium rounded shadow-lg flex items-center gap-2 ${
            isClosing ? "toast-exit" : "toast-appear"
          } ${
            toast.kind === "success"
              ? "bg-success/90 text-bg-primary"
              : toast.kind === "error"
                ? "bg-error/90 text-bg-primary"
                : toast.kind === "warning"
                  ? "bg-warning/90 text-bg-primary"
                  : "bg-bg-elevated text-text-primary border border-border"
          }`}
        >
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] leading-none tracking-wide border ${
              toast.kind === "success"
                ? "border-bg-primary/30 bg-bg-primary/10"
                : toast.kind === "error"
                  ? "border-bg-primary/30 bg-bg-primary/10"
                  : toast.kind === "warning"
                    ? "border-bg-primary/30 bg-bg-primary/10"
                    : "border-border/80 bg-bg-primary/40"
            }`}
          >
            {toast.kind === "success"
              ? "OK"
              : toast.kind === "error"
                ? "ERR"
                : toast.kind === "warning"
                  ? "WARN"
                  : "INFO"}
          </span>
          <span>{toast.message}</span>
        </div>
      )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used within a ToastProvider");
  }
  return ctx;
}

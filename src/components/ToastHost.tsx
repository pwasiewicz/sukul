import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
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

  // Stabilna wartosc kontekstu — inaczej kazdy toast (pokazanie/zamykanie/ukrycie) re-renderowalby
  // wszystkich konsumentow (useTauriCommand jest prawie wszedzie), mimo memo
  const value = useMemo(() => ({ showToast }), [showToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {toast && (
        <div
          className={`popover fixed top-14 right-4 z-[60] flex items-center gap-2.5 py-2! px-3! text-[12.5px] text-text-primary max-w-[420px] ${
            isClosing ? "toast-exit" : "toast-appear"
          }`}
        >
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              toast.kind === "success"
                ? "bg-success"
                : toast.kind === "error"
                  ? "bg-error"
                  : toast.kind === "warning"
                    ? "bg-warning"
                    : "bg-accent"
            }`}
          />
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

import { type RefObject, useCallback } from "react";
import { useToast } from "../components/ToastHost";

/** Obraz elementu `targetRef` do schowka (html-to-image ladowane na zadanie). */
export function useScreenshot(targetRef: RefObject<HTMLElement | null>) {
  const { showToast } = useToast();

  return useCallback(async () => {
    const el = targetRef.current;
    if (!el) return;

    try {
      const bgColor = getComputedStyle(document.documentElement).getPropertyValue("--color-bg-app").trim();
      const { toBlob } = await import("html-to-image");
      const blob = await toBlob(el, {
        backgroundColor: bgColor || "#1e1e2e",
        pixelRatio: 2,
      });
      if (!blob) {
        showToast("Failed to create image", "error");
        return;
      }

      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      showToast("Copied to clipboard!", "success");
    } catch (e) {
      console.error("Screenshot failed:", e);
      showToast("Error — try saving to a file", "error");
    }
  }, [showToast, targetRef]);
}

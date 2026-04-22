import { useCallback } from "react";
import { useToast } from "../components/ToastHost";
import { formatError, normalizeError } from "../utils/errors";
import { TAURI_COMMANDS, type TauriCommandKey } from "../constants/tauriCommands";

interface RunOptions {
  successMessage?: string;
  errorMessage?: string;
  toastOnSuccess?: boolean;
  toastOnError?: boolean;
  durationMs?: number;
  logPrefix?: string;
}

type RunOverrides = Omit<RunOptions, "errorMessage" | "logPrefix"> &
  Partial<Pick<RunOptions, "errorMessage" | "logPrefix">>;

export function useTauriCommand() {
  const { showToast } = useToast();

  const run = useCallback(
    async <T>(
      commandKey: TauriCommandKey,
      action: () => Promise<T>,
      overrides: RunOverrides = {}
    ): Promise<T> => {
      const base = TAURI_COMMANDS[commandKey];
      const {
        successMessage,
        errorMessage = base.errorMessage,
        toastOnSuccess = false,
        toastOnError = true,
        durationMs = 3500,
        logPrefix = base.logPrefix,
      } = overrides;

      try {
        const result = await action();
        if (toastOnSuccess && successMessage) {
          showToast(successMessage, "success", durationMs);
        }
        return result;
      } catch (e) {
        const err = normalizeError(e, errorMessage);
        const message = formatError(err);
        const prefix = logPrefix ? `${logPrefix}: ` : "";
        console.error(`${prefix}${message}`);
        if (toastOnError) {
          showToast(message.startsWith(errorMessage) ? message : `${errorMessage}: ${message}`, "error", durationMs);
        }
        throw e;
      }
    },
    [showToast]
  );

  const runSilent = useCallback(
    async <T>(commandKey: TauriCommandKey, action: () => Promise<T>): Promise<T> => {
      return run(commandKey, action, { toastOnError: false, toastOnSuccess: false });
    },
    [run]
  );

  return { run, runSilent };
}

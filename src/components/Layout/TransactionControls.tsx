import { memo } from "react";
import { CheckIcon, UndoIcon } from "../ui/Icons";
import type { OpenTxStatus } from "../../utils/transactions";

/** Plakietka TX na karcie edytora. */
export const TxBadge = memo(function TxBadge({ status }: { status: OpenTxStatus }) {
  const failed = status === "failed";
  return (
    <span
      className={`px-1 rounded text-[10px] font-semibold leading-[15px] shrink-0 ${
        failed ? "bg-error/20 text-error" : "bg-warning/20 text-warning"
      }`}
      title={failed ? "Transaction aborted by an error — roll it back" : "Open transaction — uncommitted changes, locks held"}
    >
      TX
    </span>
  );
});

/** Commit / Rollback w pasku glownym (aktywna karta z otwarta transakcja). */
export const TxToolbar = memo(function TxToolbar({
  status,
  disabled,
  onEnd,
}: {
  status: OpenTxStatus;
  disabled: boolean;
  onEnd: (commit: boolean) => void;
}) {
  const failed = status === "failed";
  return (
    <>
      <div className="w-px h-5 bg-text-primary/10 mx-1.5" />
      <button
        className="tool-btn pr-2.5"
        onClick={() => onEnd(true)}
        disabled={disabled || failed}
        title={
          failed
            ? "The transaction was aborted by an error — it can only be rolled back"
            : "Commit the open transaction of this tab"
        }
      >
        <CheckIcon size={15} className="text-success" />
        <span className="text-[13px]">Commit</span>
      </button>
      <button
        className="tool-btn pr-2.5"
        onClick={() => onEnd(false)}
        disabled={disabled}
        title="Roll back the open transaction of this tab"
      >
        <UndoIcon size={15} className="text-error" />
        <span className="text-[13px]">Rollback</span>
      </button>
    </>
  );
});

/** Wpis w pasku statusu. */
export const TxStatusItem = memo(function TxStatusItem({ status }: { status: OpenTxStatus }) {
  const failed = status === "failed";
  return (
    <span className={`flex items-center gap-1.5 ${failed ? "text-error" : "text-warning"}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${failed ? "bg-error" : "bg-warning"}`} />
      {failed ? "Transaction aborted — roll back" : "Transaction open"}
    </span>
  );
});

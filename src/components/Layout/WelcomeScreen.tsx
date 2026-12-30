import { AppLogo } from "../ui/EngineBadge";
import { FileIcon, FilePlusIcon, PlusIcon, ServerIcon } from "../ui/Icons";

interface WelcomeScreenProps {
  onNewConnection: () => void;
  onNewSql: () => void;
  onOpenSql: () => void;
}

/** Widok bez otwartej karty. */
export function WelcomeScreen({ onNewConnection, onNewSql, onOpenSql }: WelcomeScreenProps) {
  return (
    <div className="island flex-1 mb-1.5 flex items-center justify-center">
      <div className="flex flex-col items-center gap-5 text-center select-none">
        <AppLogo size={56} />
        <div>
          <div className="text-lg font-semibold">Sukul</div>
          <div className="text-text-muted text-xs mt-1">PostgreSQL · SQL Server · MySQL</div>
        </div>
        <div className="flex flex-col gap-1 min-w-[280px] text-[13px]">
          <button className="menu-item" onClick={onNewConnection}>
            <span className="flex items-center gap-2"><PlusIcon size={14} />New connection</span>
          </button>
          <button className="menu-item" onClick={onNewSql}>
            <span className="flex items-center gap-2"><FilePlusIcon size={14} />New SQL</span>
            <span className="menu-shortcut">Ctrl+N</span>
          </button>
          <button className="menu-item" onClick={onOpenSql}>
            <span className="flex items-center gap-2"><FileIcon size={14} />Open SQL file</span>
            <span className="menu-shortcut">Ctrl+O</span>
          </button>
          <div className="menu-item pointer-events-none text-text-muted!">
            <span className="flex items-center gap-2"><ServerIcon size={14} />Click a server in Explorer to query</span>
          </div>
        </div>
      </div>
    </div>
  );
}

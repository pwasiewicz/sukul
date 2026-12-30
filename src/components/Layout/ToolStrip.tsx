import { DatabaseIcon, FileIcon, FilePlusIcon, PlugIcon, SettingsIcon } from "../ui/Icons";

interface ToolStripProps {
  sidebarVisible: boolean;
  onToggleSidebar: () => void;
  onNewSql: () => void;
  onNewConnection: () => void;
  onOpenSql: () => void;
  onOpenSettings: () => void;
}

/** Pionowy pasek narzedzi po lewej. */
export function ToolStrip({
  sidebarVisible,
  onToggleSidebar,
  onNewSql,
  onNewConnection,
  onOpenSql,
  onOpenSettings,
}: ToolStripProps) {
  return (
    <nav className="w-11 flex flex-col items-center gap-1 shrink-0">
      <button
        className="tool-btn h-8 w-8"
        data-active={sidebarVisible}
        onClick={onToggleSidebar}
        title="Explorer (Alt+1)"
      >
        <DatabaseIcon size={17} />
      </button>
      <button className="tool-btn h-8 w-8" onClick={onNewSql} title="New SQL (Ctrl+N)">
        <FilePlusIcon size={17} />
      </button>
      <button className="tool-btn h-8 w-8" onClick={onNewConnection} title="New connection">
        <PlugIcon size={17} />
      </button>
      <button className="tool-btn h-8 w-8" onClick={onOpenSql} title="Open SQL file (Ctrl+O)">
        <FileIcon size={17} />
      </button>
      <div className="mt-auto mb-1.5 flex flex-col items-center gap-1">
        <button className="tool-btn h-8 w-8" onClick={onOpenSettings} title="Settings">
          <SettingsIcon size={17} />
        </button>
      </div>
    </nav>
  );
}

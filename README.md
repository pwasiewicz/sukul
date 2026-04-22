<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Sukul" width="128" />
</p>

<h1 align="center">Sukul</h1>

<p align="center">
  Lightweight, fast desktop SQL client for PostgreSQL, SQL Server and MySQL.
  <br />
  Built with <strong>Tauri 2</strong> (Rust) and <strong>React 19</strong>.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri-2-blue?logo=tauri&logoColor=white" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/Rust-1.82+-orange?logo=rust&logoColor=white" alt="Rust" />
  <img src="https://img.shields.io/badge/React-19-61dafb?logo=react&logoColor=white" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178c6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/License-MIT-green" alt="License" />
</p>

<!-- Uncomment when you have screenshots:
<p align="center">
  <img src="docs/screenshots/main.png" alt="Sukul - main view" width="800" />
</p>
-->

---

## Features

- **Multi-engine** — PostgreSQL, SQL Server, MySQL from a single app
- **Monaco Editor** — full SQL editing with syntax highlighting, formatting (Shift+Alt+F) and smart autocomplete (tables, columns, schemas)
- **SSH Tunnel** — connect to databases through SSH with password or key file authentication
- **Large file support** — open and execute SQL files up to 200MB+ (three-tier editor: Monaco / lightweight Monaco / virtual scrolling viewer)
- **Connection string flexibility** — supports standard, .NET/ADO.NET and URL formats
- **Workspace** — organize connections in folders with drag & drop, auto-saved between sessions
- **Multi-tab** — multiple editor tabs per connection, each with independent database context
- **Schema browser** — tree view of tables, views, functions and stored procedures with lazy loading
- **Context menu actions** — New Query (opens tab in DB context), Copy name, Select Top 1000 Rows, Script routine as CREATE, Refresh
- **Results grid** — virtual scrolling for 100k+ rows, resizable columns, cell peek, CSV export
- **Messages panel** — SQL errors with expandable DETAIL / HINT blocks, per-statement timing
- **Screenshot** — capture editor + results to clipboard (Ctrl+Shift+X)
- **Query cancellation** — cancel running queries from the UI (PostgreSQL `pg_cancel_backend`, MySQL `KILL QUERY`)
- **Execution plans** — visual EXPLAIN viewer with cost bars for PostgreSQL (JSON), MySQL (JSON) and SQL Server (XML showplan)
- **Multi-result** — stacked SSMS-style collapsible result sets for multi-statement queries
- **Cross-database queries** — seamless per-database pool management for PostgreSQL
- **PostGIS support** — automatic EWKB to WKT conversion for geography/geometry columns
- **DBeaver import** — import connections from DBeaver (auto-decrypts credentials)
- **Themes** — 3 UI themes (Catppuccin Mocha, Latte, Gray) + 9 Monaco editor themes (Dracula, One Dark Pro, Monokai, GitHub Light/Dark, VS built-ins)

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Desktop runtime | [Tauri 2](https://tauri.app/) (Rust) |
| Database drivers | `tokio-postgres` + `deadpool-postgres`, `tiberius`, `mysql_async` |
| SSH | `russh` / `russh-keys` |
| Frontend | React 19, TypeScript, [Monaco Editor](https://microsoft.github.io/monaco-editor/) |
| Styling | Tailwind CSS v4 (multi-theme: Mocha / Latte / Gray) |
| Build | pnpm, Vite 7 |

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+Enter` / `F5` | Execute query (selection or full editor) |
| `Ctrl+O` | Open SQL file |
| `Ctrl+S` | Save |
| `Ctrl+Shift+S` | Save as |
| `Shift+Alt+F` | Format SQL |
| `Ctrl+Shift+X` | Screenshot to clipboard |
| `Ctrl+T` | New tab (same connection) |
| `Ctrl+W` | Close tab |

## Getting Started

### Prerequisites

- [Rust](https://rustup.rs/) (stable, 1.75+)
- [Node.js](https://nodejs.org/) (20+)
- [pnpm](https://pnpm.io/) (9+)
- **Windows**: WebView2 (pre-installed on Windows 10/11)

### Development

> **Note:** Run from Windows (not WSL) — Tauri needs native access to WebView2.

```bash
# Install frontend dependencies
pnpm install

# Start dev server + Tauri window
pnpm tauri dev
```

### Build

```bash
pnpm tauri build
```

Output:
- `src-tauri/target/release/Sukul.exe` — standalone executable
- `src-tauri/target/release/bundle/msi/*.msi` — MSI installer
- `src-tauri/target/release/bundle/nsis/*.exe` — NSIS installer

## Project Structure

```
src/                          # Frontend (React + TypeScript)
├── api/
│   └── tauri.ts                  # IPC command wrappers (invoke helpers)
├── components/
│   ├── Editor/
│   │   ├── SqlEditor.tsx         # Monaco editor (uncontrolled, memo'd)
│   │   └── PlainTextEditor.tsx   # Virtual scrolling viewer (50MB+)
│   ├── Layout/
│   │   ├── AppLayout.tsx         # Main layout, tab management, resize
│   │   └── TopMenu.tsx           # File menu with shortcuts
│   ├── Results/
│   │   ├── ResultsGrid.tsx       # Virtual scrolling table
│   │   ├── ResultsPanel.tsx      # Results/Messages/Plan tab wrapper
│   │   ├── MessagesPanel.tsx     # SQL errors with DETAIL/HINT
│   │   └── PlanViewer.tsx        # Visual EXPLAIN plan viewer
│   ├── Sidebar/
│   │   ├── DatabaseTree.tsx      # Workspace tree with custom DnD
│   │   └── ConnectionDialog.tsx  # Connection + SSH tunnel config
│   ├── Settings/
│   │   └── SettingsModal.tsx     # Theme picker (UI + Monaco)
│   └── ToastHost.tsx             # Global toast notifications
├── constants/
│   └── tauriCommands.ts          # Command names, log prefixes, error messages
├── hooks/
│   ├── useTabs.ts                # Tab management (open, close, switch, state)
│   ├── useTauriCommand.ts        # Standardized IPC calls with logging/errors
│   └── useTheme.ts               # ThemeProvider + localStorage persistence
├── styles/
│   └── globals.css               # Tailwind @theme, CSS custom properties, themes
├── types/
│   ├── database.ts               # DB types (QueryResult, ColumnMeta, etc.)
│   └── ui.ts                     # UI types (Tab, ThemeName, etc.)
└── utils/
    ├── errors.ts                 # Error formatting helpers
    └── workspace.ts              # Immutable workspace tree operations

src-tauri/src/                # Backend (Rust)
├── db/
│   ├── mod.rs                    # DatabaseBackend trait
│   ├── types.rs                  # Shared types (QueryResult, DbError, etc.)
│   ├── postgres.rs               # PostgreSQL (deadpool, cross-db pools)
│   ├── mssql.rs                  # SQL Server (tiberius)
│   └── mysql.rs                  # MySQL (mysql_async)
├── commands/
│   ├── connection.rs             # Connect/disconnect with SSH tunnel support
│   ├── query.rs                  # Execute + cancel + explain queries
│   ├── schema.rs                 # Schema/table/column/routine introspection
│   ├── workspace.rs              # Workspace persistence
│   ├── export.rs                 # File I/O (including raw IPC)
│   └── import.rs                 # DBeaver connection import
├── ssh_tunnel.rs                 # SSH local port forwarding (russh)
└── state.rs                      # AppState (connections + tunnels)
```

## Architecture Highlights

- **Trait-based DB engines** — each database engine implements `DatabaseBackend` trait. Adding a new engine = new file, zero switch statements.
- **SQL generation in Rust** — frontend never constructs SQL. It asks the backend for query strings via trait methods.
- **WebView2 performance** — heavy components wrapped in `React.memo()`. No TanStack Table, no react-arborist, no react-resizable-panels — all replaced with minimal custom implementations because WebView2 doesn't tolerate unnecessary re-renders.
- **Custom DnD** — HTML5 Drag & Drop doesn't work in WebView2. Mouse-based implementation with `elementFromPoint()`.
- **Three-tier editor** — files <5MB get full Monaco, 5-50MB get lightweight Monaco (no syntax/autocomplete), >50MB get a custom virtual scrolling viewer.
- **Raw IPC** — large files transferred as raw bytes (`tauri::ipc::Response`), skipping JSON serialization overhead.
- **Multi-result** — `execute_query` returns `Vec<QueryResult>` for multi-statement SQL. PG splits statements manually, MSSQL uses native `into_results()`, MySQL iterates result sets.
- **Execution plans** — `explain_query` returns structured plan data. PG uses `EXPLAIN (FORMAT JSON)`, MySQL uses `EXPLAIN FORMAT=JSON`, MSSQL uses `SET STATISTICS XML ON`. Visual viewer renders node trees with relative cost bars.
- **Schema browser** — introspection includes tables, views, columns, and routines (functions/procedures) with definition viewer.

## License

MIT

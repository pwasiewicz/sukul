#!/usr/bin/env bash
# Buduje Sukul i instaluje go dla biezacego uzytkownika (bez sudo):
#   ~/.local/bin/sukul
#   ~/.local/bin/sukul-update   (git pull + build + install z tego repo)
#   ~/.local/share/applications/com.sukul.app.desktop
#   ~/.local/share/icons/hicolor/*/apps/com.sukul.app.png
#
# Uzycie:
#   scripts/install-linux.sh             # build + install (albo update)
#   scripts/install-linux.sh --pull      # najpierw git pull --ff-only
#   scripts/install-linux.sh --uninstall # usuwa wszystko powyzej
#   sukul-update                         # = scripts/install-linux.sh --pull
set -euo pipefail

APP_ID="com.sukul.app"
BIN_NAME="sukul"
UPDATE_NAME="sukul-update"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

BIN_DIR="${XDG_BIN_HOME:-$HOME/.local/bin}"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
APPS_DIR="$DATA_DIR/applications"
ICONS_DIR="$DATA_DIR/icons/hicolor"
DESKTOP_FILE="$APPS_DIR/$APP_ID.desktop"

# rozmiar -> plik zrodlowy w src-tauri/icons
ICON_SIZES=("32x32:32x32.png" "128x128:128x128.png" "256x256:128x128@2x.png" "512x512:icon.png")

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

refresh_caches() {
    command -v update-desktop-database >/dev/null && update-desktop-database -q "$APPS_DIR" || true
    command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t "$ICONS_DIR" 2>/dev/null || true
}

uninstall() {
    log "Usuwam Sukul"
    rm -f "$BIN_DIR/$BIN_NAME" "$BIN_DIR/$UPDATE_NAME" "$DESKTOP_FILE"
    for entry in "${ICON_SIZES[@]}"; do
        rm -f "$ICONS_DIR/${entry%%:*}/apps/$APP_ID.png"
    done
    refresh_caches
    log "Gotowe (dane aplikacji w $DATA_DIR/$APP_ID zostaly nietkniete)"
}

check_deps() {
    local missing=()
    command -v cargo >/dev/null || missing+=("rustup  (potem: rustup default stable)")
    command -v pnpm >/dev/null || missing+=("pnpm")
    pkg-config --exists webkit2gtk-4.1 2>/dev/null || missing+=("webkit2gtk-4.1")
    if ((${#missing[@]})); then
        printf '  - %s\n' "${missing[@]}" >&2
        die "brakuje zaleznosci (sudo pacman -S --needed rustup webkit2gtk-4.1 pnpm)"
    fi
}

build() {
    cd "$REPO_DIR"
    if [[ "${PULL:-0}" == 1 ]]; then
        log "git pull --ff-only"
        git pull --ff-only
    fi
    log "pnpm install"
    pnpm install --frozen-lockfile
    log "Budowanie (release)"
    pnpm tauri build --no-bundle
}

install_files() {
    local src="$REPO_DIR/src-tauri/target/release/$BIN_NAME"
    [[ -x "$src" ]] || die "nie ma binarki: $src"

    log "Instaluje binarke -> $BIN_DIR/$BIN_NAME"
    mkdir -p "$BIN_DIR"
    # kopia + mv, zeby update dzialal nawet przy uruchomionej aplikacji ("Text file busy")
    local tmp="$BIN_DIR/.$BIN_NAME.new"
    install -m755 "$src" "$tmp"
    mv -f "$tmp" "$BIN_DIR/$BIN_NAME"

    log "Instaluje komende aktualizacji -> $BIN_DIR/$UPDATE_NAME"
    cat >"$BIN_DIR/$UPDATE_NAME" <<EOF
#!/usr/bin/env bash
# Aktualizuje Sukul: git pull + build + install (repo: $REPO_DIR)
exec "$REPO_DIR/scripts/install-linux.sh" --pull "\$@"
EOF
    chmod 755 "$BIN_DIR/$UPDATE_NAME"

    log "Instaluje ikony"
    for entry in "${ICON_SIZES[@]}"; do
        install -Dm644 "$REPO_DIR/src-tauri/icons/${entry#*:}" "$ICONS_DIR/${entry%%:*}/apps/$APP_ID.png"
    done

    log "Instaluje wpis w launcherze -> $DESKTOP_FILE"
    mkdir -p "$APPS_DIR"
    cat >"$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=Sukul
GenericName=SQL Client
Comment=Desktop SQL client: PostgreSQL, SQL Server, MySQL
Exec=$BIN_DIR/$BIN_NAME
Icon=$APP_ID
Terminal=false
Categories=Development;Database;
Keywords=sql;postgres;postgresql;mssql;mysql;database;
StartupWMClass=$BIN_NAME
EOF

    refresh_caches
    local commit
    commit="$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo '?')"
    log "Zainstalowano Sukul ($commit). Jesli dzialal, uruchom go ponownie. Aktualizacja: $UPDATE_NAME"
}

case "${1:-}" in
    --uninstall) uninstall; exit 0 ;;
    --pull) PULL=1 ;;
    "") ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "nieznana opcja: $1 (--pull | --uninstall | --help)" ;;
esac

check_deps
build
install_files

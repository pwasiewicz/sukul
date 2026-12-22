# tiberius 0.13.0 — lokalna latka Sukul

Kopia `tiberius 0.13.0` z crates.io, podpieta w `src-tauri/Cargo.toml` przez `[patch.crates-io]`.
Usuniete tylko `[[example]]`/`[[test]]` z `Cargo.toml` (pliki nie sa kopiowane).

Zmiana (wszystkie miejsca oznaczone `[Sukul patch]`): komunikaty serwera dla zakladki Messages.

- `src/server_message.rs` — `ServerMessage` (`Info`/`Error`/`RowCount`) + `MessageDetails`, eksport w `lib.rs`
- `client/connection.rs` — bufor `messages` (domyslnie wylaczony, limit `MAX_COLLECTED_MESSAGES`)
- `tds/stream/token.rs` — `get_info`/`get_error`/`get_done_value`/`get_done_in_proc_value` dopisuja do bufora
- `tds/codec/token/token_done.rs` — `has_count()`
- `client.rs` — publiczne `Client::collect_messages(bool)` i `Client::take_messages()`

Druga zmiana: `Client::transaction_open()` — czy serwer zglosil otwarta transakcje (deskryptor z
ENVCHANGE BeginTransaction, ktory tiberius i tak sledzi dla naglowkow ALL_HEADERS). Sukul pomija dzieki
temu sonde `@@TRANCOUNT` po kazdym zapytaniu, gdy transakcji nie ma.

Upstream dekoduje INFO, ale go nie udostepnia (TODO(surface) w `ReceivedToken::Info`), a `Client::query`
przewija strumien do pierwszego result setu, wiec komunikaty przed nim gina. Zbieranie jest na poziomie
polaczenia, nie `QueryStream`.

Aktualizacja tiberius: skopiuj nowa wersje, nanies latke ponownie (grep `[Sukul patch]`), albo usun
vendor, jesli upstream udostepni komunikaty.

# tokio-postgres 0.7.19 — lokalna latka Sukul

Kopia `tokio-postgres 0.7.19` z crates.io, podpieta w `src-tauri/Cargo.toml` przez `[patch.crates-io]`.
Usuniete tylko `[[test]]`/`[[bench]]` z `Cargo.toml` (katalogi `tests`/`benches` nie sa kopiowane).

Zmiany (wszystkie miejsca oznaczone `[Sukul patch]`): status transakcji z ReadyForQuery oraz
`Client::backend_pid()` (PID procesu serwera z BackendKeyData — monitor aktywnosci rozpoznaje sesje kart).

- `codec.rs` — `PostgresCodec { tx_status: Arc<AtomicU8> }`; dekoder zapisuje bajt statusu ReadyForQuery
  (`I`/`T`/`E`) przed oddaniem odpowiedzi klientowi
- `connect_raw.rs` — wspolny `Arc` dla kodeka i klienta
- `client.rs` — `pub enum TransactionStatus` + `Client::transaction_status()`, eksport w `lib.rs`

Upstream nie udostepnia odpowiednika libpq `PQtransactionStatus`. Zastepcze zapytanie probne
(`SELECT now() = statement_timestamp()`) pobieralo snapshot transakcji: `BEGIN` + osobne
`SET TRANSACTION ISOLATION LEVEL ...` konczylo sie bledem, a w REPEATABLE READ snapshot powstawal
w chwili sondy. Status z protokolu nie kosztuje rundy do serwera.

Status jest aktualny po zapytaniu odczytanym do ReadyForQuery. Po bledzie (ErrorResponse wraca do
klienta przed ReadyForQuery) albo porzuconym strumieniu: najpierw `simple_query("")` (pusta
odpowiedz + ReadyForQuery, bez snapshotu i bez wpisu w logu serwera).

Aktualizacja tokio-postgres: skopiuj nowa wersje, nanies latke ponownie (grep `[Sukul patch]`),
albo usun vendor, jesli upstream udostepni status transakcji.

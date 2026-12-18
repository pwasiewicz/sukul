//! [Sukul patch] Server messages (INFO / ERROR / DONE row counts) collected on
//! the connection, so a client can show them the way SSMS does in its Messages
//! tab. Upstream tiberius decodes INFO tokens but never surfaces them, and the
//! query stream drops DONE row counts and every token that arrives before the
//! first result set (`Client::query` forwards to the first metadata).
//!
//! Collection is off by default: a connection that never calls
//! [`Client::collect_messages`] behaves exactly like upstream.
//!
//! [`Client::collect_messages`]: crate::Client::collect_messages

/// Most messages kept per collection window. A batch printing in a tight loop
/// must not grow memory without bound; the excess is only counted.
pub(crate) const MAX_COLLECTED_MESSAGES: usize = 100_000;

/// A message the server sent while executing a request, in arrival order.
#[derive(Debug, Clone)]
pub enum ServerMessage {
    /// INFO token: `PRINT`, `RAISERROR` with severity 10 or lower,
    /// `SET STATISTICS IO/TIME` output, DBCC output and similar.
    Info(MessageDetails),
    /// ERROR token. Many statement-level errors do not abort the batch: the
    /// server goes on with the next statement and later result sets follow.
    Error(MessageDetails),
    /// DONE / DONEINPROC token with the count bit set (`SET NOCOUNT OFF`):
    /// the "(N rows affected)" line.
    RowCount(u64),
}

/// The body shared by INFO and ERROR tokens (MS-TDS 2.2.7.10 / 2.2.7.13).
#[derive(Debug, Clone)]
pub struct MessageDetails {
    /// Message number (`Msg` in SSMS); 0 for `PRINT`.
    pub number: u32,
    /// Error state.
    pub state: u8,
    /// Severity (`Level` in SSMS); INFO messages are 10 or lower.
    pub class: u8,
    /// Message text.
    pub message: String,
    /// Server name.
    pub server: String,
    /// Procedure the message came from, empty for the batch itself.
    pub procedure: String,
    /// Line in the batch (or in `procedure`), 1-based; 0 when unknown.
    pub line: u32,
}

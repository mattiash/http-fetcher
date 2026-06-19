/// Parse a line from stdin into a command.
/// Input formats:
///   "<requestId> <url>"
///   "<requestId> cancel"
pub fn parse_input(line: &str) -> Option<InputMsg> {
    let line = line.trim_end_matches('\n').trim_end_matches('\r');
    let (id, rest) = line.split_once(' ')?;
    if id.is_empty() || rest.is_empty() {
        return None;
    }
    let id = id.to_string();
    if rest == "cancel" {
        Some(InputMsg::Cancel(id))
    } else {
        Some(InputMsg::Fetch { id, url: rest.to_string() })
    }
}

pub enum InputMsg {
    Fetch { id: String, url: String },
    Cancel(String),
}

use bytes::Bytes;

/// Output messages sent from fetch tasks to the stdout writer.
pub enum OutputMsg {
    /// Final success — body is the raw response bytes.
    Ok { id: String, body: Bytes },
    /// Retry notification — emitted before each retry.
    Retrying { id: String, status: u16, attempt: u32, body: Bytes },
    /// Final error (non-retriable or max retries exceeded).
    Error { id: String, code: String, body: Bytes },
    /// Request was cancelled.
    Cancelled { id: String },
}

/// Serialize an OutputMsg into the length-prefix wire format and append to `buf`.
pub fn encode(msg: OutputMsg, buf: &mut Vec<u8>) {
    match msg {
        OutputMsg::Ok { id, body } => {
            let header = format!("{} ok {}\n", id, body.len());
            buf.extend_from_slice(header.as_bytes());
            buf.extend_from_slice(&body);
        }
        OutputMsg::Retrying { id, status, attempt, body } => {
            let header = format!("{} retrying {} {} {}\n", id, status, attempt, body.len());
            buf.extend_from_slice(header.as_bytes());
            buf.extend_from_slice(&body);
        }
        OutputMsg::Error { id, code, body } => {
            let header = format!("{} error {} {}\n", id, code, body.len());
            buf.extend_from_slice(header.as_bytes());
            buf.extend_from_slice(&body);
        }
        OutputMsg::Cancelled { id } => {
            let line = format!("{} cancelled\n", id);
            buf.extend_from_slice(line.as_bytes());
        }
    }
}

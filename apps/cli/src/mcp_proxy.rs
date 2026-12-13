use std::time::Duration;

use reqwest::header::CONTENT_TYPE;
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use workbench_core::loopback_http_client;

use crate::error::CliError;

const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const MCP_HTTP_TIMEOUT: Duration = Duration::from_mins(5);

pub async fn probe_daemon(base_url: &str) -> bool {
    let Ok(http) = loopback_http_client() else {
        return false;
    };
    let url = format!("{}/health", base_url.trim_end_matches('/'));
    let Ok(resp) = http.get(url).timeout(PROBE_TIMEOUT).send().await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    resp.json::<Value>()
        .await
        .ok()
        .and_then(|v| v.get("ok").and_then(Value::as_bool))
        .unwrap_or(false)
}

pub async fn serve_stdio_proxy(base_url: &str, bearer_token: Option<&str>) -> Result<(), CliError> {
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    serve_reader_writer_proxy(base_url, bearer_token, stdin, stdout).await
}

pub async fn serve_reader_writer_proxy<R, W>(
    base_url: &str,
    bearer_token: Option<&str>,
    reader: R,
    mut stdout: W,
) -> Result<(), CliError>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let http = loopback_http_client()?;
    let mcp_url = format!("{}/mcp", base_url.trim_end_matches('/'));
    let mut lines = reader.lines();
    let mut session_id: Option<String> = None;

    while let Some(raw_line) = lines.next_line().await? {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req_id = serde_json::from_str::<Value>(trimmed)
            .ok()
            .and_then(|v| v.get("id").cloned())
            .filter(|id| !id.is_null());

        let trace_id = crate::client::next_cli_trace_id();
        let mut req = http
            .post(&mcp_url)
            .timeout(MCP_HTTP_TIMEOUT)
            .header(CONTENT_TYPE, "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("x-trace-id", &trace_id)
            .body(trimmed.to_owned());
        if let Some(tok) = bearer_token {
            req = req.bearer_auth(tok);
        }
        if let Some(sid) = session_id.as_deref() {
            req = req.header("Mcp-Session-Id", sid);
        }

        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(err) => {
                if let Some(id) = req_id {
                    write_json_line(
                        &mut stdout,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32000, "message": format!("Daemon MCP proxy transport error: {err}") }
                        }),
                    )
                    .await?;
                }
                continue;
            }
        };

        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            session_id = Some(sid.to_owned());
        }

        let status = resp.status();
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let body = resp.text().await?;

        if status.as_u16() == 202 {
            continue;
        }
        if !status.is_success() {
            if let Some(id) = req_id {
                let message = format_http_error(status.as_u16(), &body);
                write_json_line(
                    &mut stdout,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32000, "message": message }
                    }),
                )
                .await?;
            }
            continue;
        }

        if content_type.contains("text/event-stream") {
            emit_sse_events(&mut stdout, &body).await?;
        } else {
            let trimmed_body = body.trim();
            if !trimmed_body.is_empty() {
                emit_compact_line(&mut stdout, trimmed_body).await?;
            }
        }
    }

    if let Some(sid) = session_id {
        let mut del = http.delete(&mcp_url).header("Mcp-Session-Id", sid);
        if let Some(tok) = bearer_token {
            del = del.bearer_auth(tok);
        }
        let _ = del.send().await;
    }
    Ok(())
}

fn format_http_error(status: u16, body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        format!("MCP HTTP {status}")
    } else {
        format!("MCP HTTP {status}: {trimmed}")
    }
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    stdout: &mut W,
    val: &Value,
) -> Result<(), CliError> {
    let serialized = serde_json::to_string(val)?;
    stdout.write_all(serialized.as_bytes()).await?;
    stdout.write_all(b"\n").await?;
    stdout.flush().await?;
    Ok(())
}

async fn emit_compact_line<W: AsyncWrite + Unpin>(
    stdout: &mut W,
    raw: &str,
) -> Result<(), CliError> {
    if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
        write_json_line(stdout, &parsed).await
    } else {
        stdout.write_all(raw.as_bytes()).await?;
        stdout.write_all(b"\n").await?;
        stdout.flush().await?;
        Ok(())
    }
}

async fn emit_sse_events<W: AsyncWrite + Unpin>(
    stdout: &mut W,
    sse_text: &str,
) -> Result<(), CliError> {
    let mut data_lines: Vec<&str> = Vec::new();
    for line in sse_text.lines() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            if !data_lines.is_empty() {
                let joined = data_lines.join("\n");
                data_lines.clear();
                let trimmed = joined.trim();
                if !trimmed.is_empty() {
                    emit_compact_line(stdout, trimmed).await?;
                }
            }
            continue;
        }
        if let Some(payload) = line.strip_prefix("data:") {
            data_lines.push(payload.trim_start());
        }
    }
    if !data_lines.is_empty() {
        let joined = data_lines.join("\n");
        let trimmed = joined.trim();
        if !trimmed.is_empty() {
            emit_compact_line(stdout, trimmed).await?;
        }
    }
    Ok(())
}

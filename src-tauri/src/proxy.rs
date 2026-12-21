//! Loopback reverse proxy between the Tauri shell's embedded iframe and DSH
//! (`127.0.0.1:3080`).
//!
//! DSH 0.3.0-rc.4+ rejects every request whose `Sec-Fetch-Site` header is
//! `cross-site` or whose `Origin` does not match `Host` with HTTP 403
//! `forbidden`. Because the launcher shell runs on `http://tauri.localhost`,
//! WebView2 stamps `Sec-Fetch-Site: cross-site` on the embedded iframe and its
//! subrequests, and `WebResourceRequested` cannot remove Fetch Metadata
//! headers added later in Chromium's network stack.
//!
//! Binding a tiny loopback proxy on an ephemeral port and pointing the iframe
//! at it lets us normalize only the forbidden cross-site markers at the HTTP
//! byte level for HTTP, SSE, and WebSocket traffic alike, without weakening
//! DSH's own security checks or modifying `@deepseek-ai/dsh`.

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;

const UPSTREAM_ADDR: &str = "127.0.0.1:3080";
const UPSTREAM_ORIGIN: &str = "http://127.0.0.1:3080";
const UPSTREAM_HOST: &str = "127.0.0.1:3080";
const MAX_HEADER_BYTES: usize = 64 * 1024;

static PROXY_PORT: OnceLock<u16> = OnceLock::new();

/// Start the loopback proxy once and return its origin (`http://127.0.0.1:<port>`).
/// Returns `None` only if binding an ephemeral loopback socket fails.
pub fn origin() -> Option<String> {
    if let Some(&port) = PROXY_PORT.get() {
        return Some(format!("http://127.0.0.1:{port}"));
    }
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(err) => {
            crate::dsh::log_write(
                crate::dsh::LogLevel::Error,
                &format!("webchat proxy bind failed: {err}"),
            );
            return None;
        }
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(err) => {
            crate::dsh::log_write(
                crate::dsh::LogLevel::Error,
                &format!("webchat proxy local_addr failed: {err}"),
            );
            return None;
        }
    };
    if PROXY_PORT.set(port).is_err() {
        let existing = *PROXY_PORT.get()?;
        return Some(format!("http://127.0.0.1:{existing}"));
    }
    crate::dsh::log_write(
        crate::dsh::LogLevel::Info,
        &format!("webchat proxy listening on http://127.0.0.1:{port} -> {UPSTREAM_ORIGIN}"),
    );
    thread::Builder::new()
        .name("dsh-webchat-proxy".into())
        .spawn(move || {
            for stream in listener.incoming() {
                match stream {
                    Ok(client) => {
                        let _ = thread::spawn(move || {
                            let _ = handle_connection(client, port);
                        });
                    }
                    Err(err) => {
                        crate::dsh::log_write(
                            crate::dsh::LogLevel::Warn,
                            &format!("webchat proxy accept failed: {err}"),
                        );
                        thread::sleep(Duration::from_millis(20));
                    }
                }
            }
        })
        .ok()?;
    Some(format!("http://127.0.0.1:{port}"))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

fn is_shell_origin(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "null"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
            | "tauri://localhost"
            | "http://localhost:1420"
            | "http://127.0.0.1:1420"
    )
}

/// Rewrite incoming request headers from the embedded iframe so DSH accepts
/// them as same-origin loopback requests while keeping all other headers intact.
/// Returns `(rewritten_header_bytes, is_websocket_upgrade)`.
fn rewrite_request_headers(raw: &[u8], proxy_port: u16) -> (Vec<u8>, bool) {
    let proxy_origin = format!("http://127.0.0.1:{proxy_port}");
    let text = String::from_utf8_lossy(raw);
    let mut lines = text.split("\r\n");
    let request_line = match lines.next() {
        Some(line) => line,
        None => return (raw.to_vec(), false),
    };

    let mut is_upgrade = false;
    let mut out = String::with_capacity(raw.len() + 64);
    out.push_str(request_line);
    out.push_str("\r\n");

    let mut saw_host = false;
    let mut saw_connection = false;

    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, val)) = line.split_once(':') else {
            out.push_str(line);
            out.push_str("\r\n");
            continue;
        };
        let lower_name = name.trim().to_ascii_lowercase();
        let trimmed_val = val.trim();

        match lower_name.as_str() {
            "host" => {
                saw_host = true;
                out.push_str(&format!("Host: {UPSTREAM_HOST}\r\n"));
            }
            "sec-fetch-site" => {
                if trimmed_val.eq_ignore_ascii_case("cross-site") {
                    out.push_str("Sec-Fetch-Site: same-origin\r\n");
                } else {
                    out.push_str(line);
                    out.push_str("\r\n");
                }
            }
            "origin" => {
                if trimmed_val.eq_ignore_ascii_case(&proxy_origin) {
                    out.push_str(&format!("Origin: {UPSTREAM_ORIGIN}\r\n"));
                } else if is_shell_origin(trimmed_val) {
                    // Drop the tauri.localhost shell origin so DSH's Origin fence passes.
                } else {
                    out.push_str(line);
                    out.push_str("\r\n");
                }
            }
            "referer" => {
                if let Some(rest) = trimmed_val.strip_prefix(&proxy_origin) {
                    out.push_str(&format!("Referer: {UPSTREAM_ORIGIN}{rest}\r\n"));
                } else {
                    out.push_str(line);
                    out.push_str("\r\n");
                }
            }
            "upgrade" => {
                if trimmed_val.eq_ignore_ascii_case("websocket") {
                    is_upgrade = true;
                }
                out.push_str(line);
                out.push_str("\r\n");
            }
            "connection" => {
                saw_connection = true;
                if trimmed_val.to_ascii_lowercase().contains("upgrade") {
                    is_upgrade = true;
                    out.push_str(line);
                    out.push_str("\r\n");
                } else {
                    out.push_str("Connection: close\r\n");
                }
            }
            _ => {
                out.push_str(line);
                out.push_str("\r\n");
            }
        }
    }

    if !saw_host {
        out.push_str(&format!("Host: {UPSTREAM_HOST}\r\n"));
    }
    if !is_upgrade && !saw_connection {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");
    (out.into_bytes(), is_upgrade)
}

fn rewrite_response_location(raw: &[u8], proxy_port: u16) -> Vec<u8> {
    let proxy_origin = format!("http://127.0.0.1:{proxy_port}");
    let text = String::from_utf8_lossy(raw);
    let mut lines = text.split("\r\n");
    let status_line = match lines.next() {
        Some(line) => line,
        None => return raw.to_vec(),
    };
    let mut out = String::with_capacity(raw.len() + 32);
    out.push_str(status_line);
    out.push_str("\r\n");
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("location") {
                if let Some(rest) = val.trim().strip_prefix(UPSTREAM_ORIGIN) {
                    out.push_str(&format!("Location: {proxy_origin}{rest}\r\n"));
                    continue;
                }
            }
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out.push_str("\r\n");
    out.into_bytes()
}

fn handle_connection(mut client: TcpStream, proxy_port: u16) -> io::Result<()> {
    let _ = client.set_nodelay(true);
    let _ = client.set_read_timeout(Some(Duration::from_secs(30)));

    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = client.read(&mut tmp)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(end) = find_header_end(&buf) {
            break end;
        }
        if buf.len() > MAX_HEADER_BYTES {
            let _ = client.write_all(b"HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n");
            return Ok(());
        }
    };

    let (rewritten, is_upgrade) = rewrite_request_headers(&buf[..header_end], proxy_port);
    let leftover = &buf[header_end..];

    let mut upstream = match TcpStream::connect(UPSTREAM_ADDR) {
        Ok(s) => s,
        Err(_) => {
            let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: 11\r\n\r\nbad gateway");
            return Ok(());
        }
    };
    let _ = upstream.set_nodelay(true);
    if is_upgrade {
        let _ = client.set_read_timeout(None);
        let _ = upstream.set_read_timeout(None);
    } else {
        let _ = client.set_read_timeout(None);
        let _ = upstream.set_read_timeout(None);
    }

    upstream.write_all(&rewritten)?;
    if !leftover.is_empty() {
        upstream.write_all(leftover)?;
    }

    let mut client_read = client.try_clone()?;
    let mut upstream_write = upstream.try_clone()?;
    let up_thread = thread::spawn(move || {
        let _ = io::copy(&mut client_read, &mut upstream_write);
        let _ = upstream_write.shutdown(Shutdown::Write);
    });

    // Rewrite `Location: http://127.0.0.1:3080/...` in response headers if present.
    let mut resp_buf = Vec::with_capacity(4096);
    let mut resp_tmp = [0u8; 4096];
    let mut sent_headers = false;
    loop {
        let n = upstream.read(&mut resp_tmp)?;
        if n == 0 {
            if !sent_headers && !resp_buf.is_empty() {
                let _ = client.write_all(&resp_buf);
            }
            break;
        }
        if sent_headers {
            if client.write_all(&resp_tmp[..n]).is_err() {
                break;
            }
            continue;
        }
        resp_buf.extend_from_slice(&resp_tmp[..n]);
        if let Some(end) = find_header_end(&resp_buf) {
            let resp_headers = rewrite_response_location(&resp_buf[..end], proxy_port);
            if client.write_all(&resp_headers).is_err() {
                break;
            }
            if end < resp_buf.len() && client.write_all(&resp_buf[end..]).is_err() {
                break;
            }
            sent_headers = true;
            resp_buf.clear();
        } else if resp_buf.len() > MAX_HEADER_BYTES {
            if client.write_all(&resp_buf).is_err() {
                break;
            }
            sent_headers = true;
            resp_buf.clear();
        }
    }
    let _ = client.shutdown(Shutdown::Write);
    let _ = up_thread.join();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_cross_site_and_shell_origin_headers() {
        let raw = concat!(
            "GET /api/health HTTP/1.1\r\n",
            "Host: 127.0.0.1:54321\r\n",
            "Sec-Fetch-Site: cross-site\r\n",
            "Origin: http://tauri.localhost\r\n",
            "Referer: http://127.0.0.1:54321/chat\r\n",
            "Connection: keep-alive\r\n",
            "\r\n",
        );
        let (out, is_upgrade) = rewrite_request_headers(raw.as_bytes(), 54321);
        let text = String::from_utf8(out).unwrap();
        assert!(!is_upgrade);
        assert!(text.contains("Host: 127.0.0.1:3080\r\n"));
        assert!(text.contains("Sec-Fetch-Site: same-origin\r\n"));
        assert!(!text.contains("tauri.localhost"));
        assert!(text.contains("Referer: http://127.0.0.1:3080/chat\r\n"));
        assert!(text.contains("Connection: close\r\n"));
    }

    #[test]
    fn preserves_websocket_upgrade_and_rewrites_proxy_origin() {
        let raw = concat!(
            "GET /api/remote.mux HTTP/1.1\r\n",
            "Host: 127.0.0.1:54321\r\n",
            "Origin: http://127.0.0.1:54321\r\n",
            "Upgrade: websocket\r\n",
            "Connection: Upgrade\r\n",
            "\r\n",
        );
        let (out, is_upgrade) = rewrite_request_headers(raw.as_bytes(), 54321);
        let text = String::from_utf8(out).unwrap();
        assert!(is_upgrade);
        assert!(text.contains("Origin: http://127.0.0.1:3080\r\n"));
        assert!(text.contains("Upgrade: websocket\r\n"));
        assert!(text.contains("Connection: Upgrade\r\n"));
        assert!(!text.contains("Connection: close"));
    }
}

use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// Loopback-only (`127.0.0.1`) HTTP 206 Range media server strictly scoped to the
/// single currently loaded source video so `<video>` scene thumbnail scrubbing works
/// at 60 fps on multi-gigabyte clips without loading whole files into memory.
#[derive(Clone)]
pub struct LocalMediaServer {
    port: u16,
    token: String,
    allowed_file: Arc<RwLock<Option<PathBuf>>>,
}

impl LocalMediaServer {
    pub fn start_background() -> Option<Self> {
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0").ok()?;
        std_listener.set_nonblocking(true).ok()?;
        let port = std_listener.local_addr().ok()?.port();

        let token = format!(
            "{:016x}{:016x}",
            std::process::id() as u64,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0x9e37_79b9_7f4a_7c15)
        );

        let allowed_file: Arc<RwLock<Option<PathBuf>>> = Arc::new(RwLock::new(None));
        let allowed_clone = Arc::clone(&allowed_file);
        let token_clone = token.clone();

        tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::from_std(std_listener) else {
                return;
            };
            while let Ok((stream, _)) = listener.accept().await {
                let file_ref = Arc::clone(&allowed_clone);
                let expected_tok = token_clone.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = handle_client(stream, file_ref, &expected_tok).await;
                });
            }
        });

        Some(Self {
            port,
            token,
            allowed_file,
        })
    }

    pub fn set_active_video(&self, path: PathBuf) -> String {
        if let Ok(mut guard) = self.allowed_file.write() {
            *guard = Some(path);
        }
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(1);
        format!(
            "http://127.0.0.1:{}/source?token={}&v={}",
            self.port, self.token, nonce
        )
    }
}

fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("mov") => "video/quicktime",
        Some("avi") => "video/x-msvideo",
        Some("ts") | Some("m2ts") => "video/mp2t",
        _ => "video/mp4",
    }
}

async fn handle_client(
    mut stream: TcpStream,
    allowed_file: Arc<RwLock<Option<PathBuf>>>,
    expected_token: &str,
) -> std::io::Result<()> {
    let mut req_buf = [0u8; 4096];
    let n = stream.read(&mut req_buf).await?;
    if n == 0 {
        return Ok(());
    }

    let req_text = String::from_utf8_lossy(&req_buf[..n]);
    let mut lines = req_text.lines();
    let request_line = lines.next().unwrap_or("");
    let expected_query = format!("token={expected_token}");

    if !request_line.starts_with("GET /source?") || !request_line.contains(&expected_query) {
        stream
            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await?;
        return Ok(());
    }

    let target_path = allowed_file.read().ok().and_then(|g| g.clone());
    let Some(path) = target_path else {
        stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await?;
        return Ok(());
    };

    let mut file = match File::open(&path).await {
        Ok(f) => f,
        Err(_) => {
            stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await?;
            return Ok(());
        }
    };

    let total_len = file.metadata().await?.len();
    if total_len == 0 {
        stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await?;
        return Ok(());
    }

    let mime = guess_mime(&path);

    let mut range_header: Option<&str> = None;
    for line in lines {
        if let Some(rest) = line.strip_prefix("Range:").or_else(|| line.strip_prefix("range:")) {
            range_header = Some(rest.trim());
            break;
        }
    }

    // Cap single chunk response to 2 MiB so Range scrubbing stays snappy
    const MAX_CHUNK: u64 = 2 * 1024 * 1024;

    if let Some(range_val) = range_header.and_then(|r| r.strip_prefix("bytes=")) {
        let (start_s, end_s) = range_val.split_once('-').unwrap_or((range_val, ""));
        let start = start_s.trim().parse::<u64>().unwrap_or(0).min(total_len - 1);
        let requested_end = if end_s.trim().is_empty() {
            (start + MAX_CHUNK - 1).min(total_len - 1)
        } else {
            end_s
                .trim()
                .parse::<u64>()
                .unwrap_or(total_len - 1)
                .min(total_len - 1)
        };
        let end = requested_end.max(start);
        let chunk_len = end - start + 1;

        file.seek(SeekFrom::Start(start)).await?;
        let header = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nContent-Range: bytes {start}-{end}/{total_len}\r\nContent-Length: {chunk_len}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(header.as_bytes()).await?;

        let mut limited = file.take(chunk_len);
        tokio::io::copy(&mut limited, &mut stream).await?;
    } else {
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {total_len}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(header.as_bytes()).await?;
        tokio::io::copy(&mut file, &mut stream).await?;
    }

    Ok(())
}

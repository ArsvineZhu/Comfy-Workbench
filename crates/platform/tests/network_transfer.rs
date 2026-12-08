#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::{Arc, Mutex};

use reqwest::Method;
use reqwest::header::{ACCEPT, AUTHORIZATION, HeaderMap, HeaderValue};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use workbench_platform::files::sha256_bytes;
use workbench_platform::network::{NetworkHub, is_loopback_host};
use workbench_platform::transfer::{
    TransferEngine, TransferError, TransferProgress, TransferRequest,
};

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> String {
    let mut buf = Vec::new();
    let mut tmp = [0_u8; 4096];
    loop {
        let n = socket.read(&mut tmp).await.unwrap();
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

#[tokio::test]
async fn cross_host_redirect_strips_authorization_and_rewrites_accept() {
    let origin_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_a = origin_a.local_addr().unwrap();
    let origin_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_b = origin_b.local_addr().unwrap();

    let server_a = tokio::spawn(async move {
        let (mut sock, _) = origin_a.accept().await.unwrap();
        let req = read_http_request(&mut sock).await;
        assert!(
            req.to_ascii_lowercase()
                .contains("authorization: bearer secret-pat"),
            "origin A should receive Authorization header: {req}"
        );
        let resp = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/cdn-asset\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            addr_b.port()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
    });

    let server_b = tokio::spawn(async move {
        let (mut sock, _) = origin_b.accept().await.unwrap();
        let req = read_http_request(&mut sock).await;
        let lower = req.to_ascii_lowercase();
        assert!(
            !lower.contains("authorization:"),
            "cross-origin redirect MUST strip Authorization header: {req}"
        );
        assert!(
            lower.contains("accept: */*"),
            "cross-origin redirect MUST rewrite octet-stream Accept header: {req}"
        );
        let body = b"redirected-payload";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        sock.write_all(body).await.unwrap();
    });

    let hub = NetworkHub::new().unwrap();
    assert!(is_loopback_host(Some("127.0.0.1")));
    assert!(is_loopback_host(Some("localhost")));
    assert!(!is_loopback_host(Some("huggingface.co")));

    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer secret-pat"));
    headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));

    let url = format!("http://127.0.0.1:{}/release-asset", addr_a.port());
    let resp = hub
        .send_with_safe_redirects(Method::GET, &url, headers, None, true)
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.bytes().await.unwrap().as_ref(), b"redirected-payload");

    server_a.await.unwrap();
    server_b.await.unwrap();
}

#[tokio::test]
async fn transfer_engine_range_resume_and_sha_verification() {
    let payload: Vec<u8> = b"0123456789abcdef-workbench-range-resume-payload!".to_vec();
    let expected_sha = sha256_bytes(&payload);
    let split = 16_usize;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let payload_clone = payload.clone();

    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let req = read_http_request(&mut sock).await;
        assert!(
            req.to_ascii_lowercase()
                .contains(&format!("range: bytes={split}-")),
            "expected Range header from offset {split}, got: {req}"
        );
        let tail = &payload_clone[split..];
        let end = payload_clone.len() - 1;
        let header = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {split}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            payload_clone.len(),
            tail.len()
        );
        sock.write_all(header.as_bytes()).await.unwrap();
        sock.write_all(tail).await.unwrap();
    });

    let dir = tempdir().unwrap();
    let dest = dir.path().join("model.safetensors");
    let part = dir.path().join("model.safetensors.part");
    std::fs::write(&part, &payload[..split]).unwrap();

    let engine = TransferEngine::new(NetworkHub::new().unwrap());
    let mut req = TransferRequest::new(format!("http://127.0.0.1:{}/model", addr.port()), &dest);
    req.expected_bytes = Some(payload.len() as u64);
    req.expected_sha256 = Some(expected_sha.clone());
    req.use_loopback_client = true;

    let progress_events = Arc::new(Mutex::new(Vec::<TransferProgress>::new()));
    let cb_store = Arc::clone(&progress_events);
    let result = engine
        .download_resumable(
            req,
            CancellationToken::new(),
            Some(Arc::new(move |p| {
                cb_store.lock().unwrap().push(p);
            })),
        )
        .await
        .unwrap();

    assert_eq!(result.resumed_from_bytes, split as u64);
    assert_eq!(result.bytes, payload.len() as u64);
    assert_eq!(result.sha256, expected_sha);
    assert_eq!(std::fs::read(&dest).unwrap(), payload);
    assert!(!part.exists());
    assert!(!progress_events.lock().unwrap().is_empty());

    server.await.unwrap();
}

#[tokio::test]
async fn transfer_engine_rejects_sha_mismatch_and_handles_cancel() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let _ = read_http_request(&mut sock).await;
        let body = b"corrupted-bytes";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        sock.write_all(body).await.unwrap();
    });

    let dir = tempdir().unwrap();
    let dest = dir.path().join("bad.bin");
    let engine = TransferEngine::new(NetworkHub::new().unwrap());

    let mut req = TransferRequest::new(format!("http://127.0.0.1:{}/bad", addr.port()), &dest);
    req.expected_sha256 = Some("0".repeat(64));
    req.use_loopback_client = true;

    let err = engine
        .download_resumable(req, CancellationToken::new(), None)
        .await
        .unwrap_err();
    assert!(matches!(err, TransferError::Sha256Mismatch { .. }));
    assert!(!dest.exists());
    assert!(!dir.path().join("bad.bin.part").exists());
    server.await.unwrap();

    // Cancelled token returns immediately without hitting network
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let req2 = TransferRequest::new("http://127.0.0.1:1/never", dir.path().join("c.bin"));
    let err2 = engine
        .download_resumable(req2, cancelled, None)
        .await
        .unwrap_err();
    assert!(matches!(err2, TransferError::Cancelled));
}

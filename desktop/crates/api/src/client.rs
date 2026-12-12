use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use reqwest::header::{CONTENT_TYPE, COOKIE, HeaderMap, ORIGIN, REFERER, SET_COOKIE};
use reqwest::multipart::{Form, Part};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use thiserror::Error;

use crate::config::normalize_server_url;
use crate::models::{
    ApiResponse, Chat, Contact, DownloadedMedia, Message, SendMessageRequest, SyncContactsResult,
    WhatsAppStatusData,
};

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("Invalid server URL: {0}")]
    InvalidUrl(String),
    #[error("Network request failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("Server returned unexpected response ({status}): {message}")]
    Server { status: u16, message: String },
    #[error("Authentication required or session expired")]
    Unauthorized,
    #[error("{0}")]
    Api(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignInOutcome {
    Authenticated,
    TwoFactorRequired,
}

#[derive(Clone)]
pub struct ApiClient {
    base_url: Arc<RwLock<String>>,
    cookies: Arc<RwLock<HashMap<String, String>>>,
    http: reqwest::Client,
}

impl ApiClient {
    pub fn new(server_url: &str) -> Result<Self, ApiError> {
        let normalized = normalize_server_url(server_url);
        url::Url::parse(&normalized).map_err(|err| ApiError::InvalidUrl(err.to_string()))?;

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()?;

        Ok(Self {
            base_url: Arc::new(RwLock::new(normalized)),
            cookies: Arc::new(RwLock::new(HashMap::new())),
            http,
        })
    }

    pub fn base_url(&self) -> String {
        self.base_url
            .read()
            .expect("base_url lock poisoned")
            .clone()
    }

    pub fn set_base_url(&self, server_url: &str) -> Result<(), ApiError> {
        let normalized = normalize_server_url(server_url);
        url::Url::parse(&normalized).map_err(|err| ApiError::InvalidUrl(err.to_string()))?;
        *self.base_url.write().expect("base_url lock poisoned") = normalized;
        Ok(())
    }

    pub fn set_cookie_header(&self, cookie_header: &str) {
        let mut guard = self.cookies.write().expect("cookies lock poisoned");
        guard.clear();
        for part in cookie_header.split(';') {
            let trimmed = part.trim();
            if let Some((name, value)) = trimmed.split_once('=') {
                let name = name.trim();
                let value = value.trim();
                if !name.is_empty() && !value.is_empty() {
                    guard.insert(name.to_string(), value.to_string());
                }
            }
        }
    }

    pub fn cookie_header(&self) -> String {
        let guard = self.cookies.read().expect("cookies lock poisoned");
        let mut pairs: Vec<String> = guard
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect();
        pairs.sort();
        pairs.join("; ")
    }

    pub fn clear_cookies(&self) {
        self.cookies.write().expect("cookies lock poisoned").clear();
    }

    fn record_set_cookies(&self, headers: &HeaderMap) {
        let mut guard = self.cookies.write().expect("cookies lock poisoned");
        for header_val in headers.get_all(SET_COOKIE) {
            let Ok(raw) = header_val.to_str() else {
                continue;
            };
            let first_segment = raw.split(';').next().unwrap_or_default().trim();
            let Some((name, value)) = first_segment.split_once('=') else {
                continue;
            };
            let name = name.trim();
            let value = value.trim();
            if name.is_empty() {
                continue;
            }
            let expired = value.is_empty()
                || raw.to_ascii_lowercase().contains("max-age=0");
            if expired {
                guard.remove(name);
            } else {
                guard.insert(name.to_string(), value.to_string());
            }
        }
    }

    fn endpoint(&self, path: &str) -> String {
        format!("{}{}", self.base_url(), path)
    }

    fn apply_common_headers(
        &self,
        builder: reqwest::RequestBuilder,
        include_origin: bool,
    ) -> reqwest::RequestBuilder {
        let cookie = self.cookie_header();
        let builder = if cookie.is_empty() {
            builder
        } else {
            builder.header(COOKIE, cookie)
        };
        if include_origin {
            let origin = self.base_url();
            builder
                .header(ORIGIN, origin.clone())
                .header(REFERER, format!("{origin}/"))
        } else {
            builder
        }
    }

    async fn send_api_json<T: DeserializeOwned>(
        &self,
        builder: reqwest::RequestBuilder,
    ) -> Result<T, ApiError> {
        let builder = self.apply_common_headers(builder, false);
        let response = builder.send().await?;
        self.record_set_cookies(response.headers());
        let status = response.status().as_u16();
        if status == 401 {
            return Err(ApiError::Unauthorized);
        }
        let body = response.text().await?;
        let parsed: ApiResponse<T> = serde_json::from_str(&body).map_err(|_| ApiError::Server {
            status,
            message: extract_error_message(&body, status),
        })?;
        if !parsed.success || status >= 400 {
            return Err(ApiError::Api(
                parsed
                    .error
                    .unwrap_or_else(|| format!("Request failed (HTTP {status})")),
            ));
        }
        parsed
            .data
            .ok_or_else(|| ApiError::Api("Server response missing data field".to_string()))
    }

    async fn send_api_ack(&self, builder: reqwest::RequestBuilder) -> Result<(), ApiError> {
        let builder = self.apply_common_headers(builder, false);
        let response = builder.send().await?;
        self.record_set_cookies(response.headers());
        let status = response.status().as_u16();
        if status == 401 {
            return Err(ApiError::Unauthorized);
        }
        let body = response.text().await?;
        if let Ok(parsed) = serde_json::from_str::<ApiResponse<Value>>(&body) {
            if !parsed.success || status >= 400 {
                return Err(ApiError::Api(
                    parsed
                        .error
                        .unwrap_or_else(|| format!("Request failed (HTTP {status})")),
                ));
            }
            return Ok(());
        }
        if status >= 400 {
            return Err(ApiError::Server {
                status,
                message: extract_error_message(&body, status),
            });
        }
        Ok(())
    }

    pub async fn sign_in_email(
        &self,
        email: &str,
        password: &str,
    ) -> Result<SignInOutcome, ApiError> {
        let builder = self
            .http
            .post(self.endpoint("/api/auth/sign-in/email"))
            .json(&json!({
                "email": email.trim(),
                "password": password,
            }));
        let response = self.apply_common_headers(builder, true).send().await?;
        self.record_set_cookies(response.headers());
        let status = response.status().as_u16();
        let body = response.text().await?;

        if status >= 400 {
            return Err(ApiError::Api(extract_error_message(&body, status)));
        }

        let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let two_factor = value
            .get("twoFactorRedirect")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if two_factor {
            Ok(SignInOutcome::TwoFactorRequired)
        } else {
            Ok(SignInOutcome::Authenticated)
        }
    }

    pub async fn verify_totp(&self, code: &str, trust_device: bool) -> Result<(), ApiError> {
        let builder = self
            .http
            .post(self.endpoint("/api/auth/two-factor/verify-totp"))
            .json(&json!({
                "code": code.trim(),
                "trustDevice": trust_device,
            }));
        let response = self.apply_common_headers(builder, true).send().await?;
        self.record_set_cookies(response.headers());
        let status = response.status().as_u16();
        let body = response.text().await?;
        if status >= 400 {
            return Err(ApiError::Api(extract_error_message(&body, status)));
        }
        Ok(())
    }

    pub async fn verify_backup_code(&self, code: &str) -> Result<(), ApiError> {
        let builder = self
            .http
            .post(self.endpoint("/api/auth/two-factor/verify-backup-code"))
            .json(&json!({
                "code": code.trim(),
            }));
        let response = self.apply_common_headers(builder, true).send().await?;
        self.record_set_cookies(response.headers());
        let status = response.status().as_u16();
        let body = response.text().await?;
        if status >= 400 {
            return Err(ApiError::Api(extract_error_message(&body, status)));
        }
        Ok(())
    }

    pub async fn check_session(&self) -> Result<bool, ApiError> {
        if self.cookie_header().is_empty() {
            return Ok(false);
        }
        let builder = self.http.get(self.endpoint("/api/auth/get-session"));
        let response = self.apply_common_headers(builder, false).send().await?;
        self.record_set_cookies(response.headers());
        let status = response.status().as_u16();
        if status == 401 || status == 403 {
            return Ok(false);
        }
        if status >= 400 {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::Server {
                status,
                message: extract_error_message(&body, status),
            });
        }
        let body = response.text().await?;
        let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        let has_user = value.get("user").is_some_and(|v| !v.is_null());
        let has_session = value.get("session").is_some_and(|v| !v.is_null());
        Ok(has_user && has_session)
    }

    pub async fn sign_out(&self) -> Result<(), ApiError> {
        let builder = self
            .http
            .post(self.endpoint("/api/auth/sign-out"))
            .json(&json!({}));
        let _ = self.apply_common_headers(builder, true).send().await;
        self.clear_cookies();
        Ok(())
    }

    pub async fn get_whatsapp_status(&self) -> Result<WhatsAppStatusData, ApiError> {
        self.send_api_json(self.http.get(self.endpoint("/api/whatsapp/status")))
            .await
    }

    pub async fn get_chats(&self) -> Result<Vec<Chat>, ApiError> {
        self.send_api_json(self.http.get(self.endpoint("/api/chats")))
            .await
    }

    pub async fn get_contacts(&self) -> Result<Vec<Contact>, ApiError> {
        self.send_api_json(self.http.get(self.endpoint("/api/contacts")))
            .await
    }

    pub async fn get_messages(
        &self,
        chat_id: &str,
        limit: usize,
        before: Option<i64>,
    ) -> Result<Vec<Message>, ApiError> {
        let encoded_chat = urlencoding::encode(chat_id);
        let mut url = format!(
            "{}/api/chats/{encoded_chat}/messages?limit={limit}",
            self.base_url()
        );
        if let Some(ts) = before {
            url.push_str(&format!("&before={ts}"));
        }
        self.send_api_json(self.http.get(url)).await
    }

    pub async fn send_message(
        &self,
        chat_id: &str,
        text: &str,
        reply_to_message_id: Option<String>,
    ) -> Result<Message, ApiError> {
        let payload = SendMessageRequest {
            chat_id: chat_id.to_string(),
            text: text.to_string(),
            reply_to_message_id,
        };
        self.send_api_json(
            self.http
                .post(self.endpoint("/api/messages"))
                .json(&payload),
        )
        .await
    }

    pub async fn mark_chat_read(&self, chat_id: &str) -> Result<(), ApiError> {
        self.set_chat_read(chat_id, true).await
    }

    pub async fn set_chat_read(&self, chat_id: &str, mark_read: bool) -> Result<(), ApiError> {
        let encoded_chat = urlencoding::encode(chat_id);
        let url = format!("{}/api/chats/{encoded_chat}/read", self.base_url());
        self.send_api_ack(self.http.post(url).json(&json!({ "markRead": mark_read })))
            .await
    }

    pub async fn pin_chat(&self, chat_id: &str, is_pinned: bool) -> Result<(), ApiError> {
        let encoded_chat = urlencoding::encode(chat_id);
        let url = format!("{}/api/chats/{encoded_chat}/pin", self.base_url());
        self.send_api_ack(self.http.post(url).json(&json!({ "isPinned": is_pinned })))
            .await
    }

    pub async fn archive_chat(&self, chat_id: &str, is_archived: bool) -> Result<(), ApiError> {
        let encoded_chat = urlencoding::encode(chat_id);
        let url = format!("{}/api/chats/{encoded_chat}/archive", self.base_url());
        self.send_api_ack(
            self.http
                .post(url)
                .json(&json!({ "isArchived": is_archived })),
        )
        .await
    }

    pub async fn mute_chat(
        &self,
        chat_id: &str,
        is_muted: bool,
        duration_ms: Option<i64>,
    ) -> Result<(), ApiError> {
        let encoded_chat = urlencoding::encode(chat_id);
        let url = format!("{}/api/chats/{encoded_chat}/mute", self.base_url());
        let payload = if let Some(dur) = duration_ms {
            json!({ "isMuted": is_muted, "durationMs": dur })
        } else {
            json!({ "isMuted": is_muted })
        };
        self.send_api_ack(self.http.post(url).json(&payload)).await
    }

    pub async fn delete_chat(&self, chat_id: &str) -> Result<(), ApiError> {
        let encoded_chat = urlencoding::encode(chat_id);
        let url = format!("{}/api/chats/{encoded_chat}", self.base_url());
        self.send_api_ack(self.http.delete(url)).await
    }

    pub async fn star_message(
        &self,
        chat_id: &str,
        message_id: &str,
        is_starred: bool,
    ) -> Result<(), ApiError> {
        let encoded_id = urlencoding::encode(message_id);
        let url = format!("{}/api/messages/{encoded_id}/star", self.base_url());
        self.send_api_ack(
            self.http
                .post(url)
                .json(&json!({ "chatId": chat_id, "isStarred": is_starred })),
        )
        .await
    }

    pub async fn delete_message(&self, chat_id: &str, message_id: &str) -> Result<(), ApiError> {
        let encoded_id = urlencoding::encode(message_id);
        let encoded_chat = urlencoding::encode(chat_id);
        let url = format!(
            "{}/api/messages/{encoded_id}?chatId={encoded_chat}",
            self.base_url()
        );
        self.send_api_ack(self.http.delete(url)).await
    }

    pub async fn search_messages(
        &self,
        query: &str,
        chat_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Message>, ApiError> {
        let encoded_q = urlencoding::encode(query.trim());
        let mut url = format!(
            "{}/api/messages/search?q={encoded_q}&limit={limit}",
            self.base_url()
        );
        if let Some(cid) = chat_id {
            url.push_str(&format!("&chatId={}", urlencoding::encode(cid)));
        }
        self.send_api_json(self.http.get(url)).await
    }

    pub async fn sync_contacts(&self) -> Result<SyncContactsResult, ApiError> {
        self.send_api_json(self.http.post(self.endpoint("/api/whatsapp/sync-contacts")))
            .await
    }

    pub async fn set_presence(&self, available: bool) -> Result<(), ApiError> {
        let status = if available {
            "available"
        } else {
            "unavailable"
        };
        self.send_api_ack(
            self.http
                .post(self.endpoint("/api/whatsapp/presence"))
                .json(&json!({ "status": status })),
        )
        .await
    }

    pub async fn download_media(&self, message_id: &str) -> Result<DownloadedMedia, ApiError> {
        let encoded_id = urlencoding::encode(message_id);
        let url = format!("{}/api/media/{encoded_id}", self.base_url());
        let builder = self.apply_common_headers(self.http.get(url), false);
        let response = builder.send().await?;
        self.record_set_cookies(response.headers());
        let status = response.status().as_u16();
        if status == 401 {
            return Err(ApiError::Unauthorized);
        }
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        if status >= 400 {
            let body = response.text().await.unwrap_or_default();
            return Err(ApiError::Server {
                status,
                message: extract_error_message(&body, status),
            });
        }
        let bytes = response.bytes().await?.to_vec();
        Ok(DownloadedMedia {
            bytes,
            content_type,
        })
    }

    pub async fn send_media_message(
        &self,
        chat_id: &str,
        file_path: &Path,
        caption: Option<String>,
        reply_to_message_id: Option<String>,
        upload_id: Option<String>,
        progress_tx: Option<tokio::sync::mpsc::UnboundedSender<(f32, String)>>,
    ) -> Result<Message, ApiError> {
        const CHUNK_SIZE_BYTES: usize = 2 * 1024 * 1024; // 2 MB chunks
        const MAX_UPLOAD_BYTES: u64 = 500 * 1024 * 1024; // 500 MB max

        let path_owned = file_path.to_path_buf();
        let meta = tokio::task::spawn_blocking(move || std::fs::metadata(&path_owned))
            .await
            .map_err(|err| ApiError::Api(format!("Failed to stat file: {err}")))?
            .map_err(|err| ApiError::Api(format!("Failed to stat file: {err}")))?;

        let file_size = meta.len();
        if file_size == 0 {
            return Err(ApiError::Api("File is empty (0 bytes).".to_string()));
        }
        if file_size > MAX_UPLOAD_BYTES {
            return Err(ApiError::Api(
                "File size exceeds 500 MB upload limit.".to_string(),
            ));
        }

        let file_name = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("attachment.bin")
            .to_string();
        let mime = guess_mime_from_path(file_path);

        if file_size <= CHUNK_SIZE_BYTES as u64 {
            if let Some(tx) = &progress_tx {
                let _ = tx.send((20.0, "Uploading file to server…".to_string()));
            }
            let path_for_read = file_path.to_path_buf();
            let bytes = tokio::task::spawn_blocking(move || std::fs::read(&path_for_read))
                .await
                .map_err(|err| ApiError::Api(format!("Failed to read file: {err}")))?
                .map_err(|err| ApiError::Api(format!("Failed to read file: {err}")))?;

            let file_part = Part::bytes(bytes)
                .file_name(file_name)
                .mime_str(mime)
                .map_err(|err| ApiError::Api(format!("Invalid MIME type: {err}")))?;

            let mut form = Form::new()
                .text("chatId", chat_id.to_string())
                .part("file", file_part);
            if let Some(cap) = caption.filter(|s| !s.trim().is_empty()) {
                form = form.text("caption", cap);
            }
            if let Some(reply_id) = reply_to_message_id {
                form = form.text("replyToMessageId", reply_id);
            }
            if let Some(uid) = upload_id {
                form = form.text("uploadId", uid);
            }

            let builder = self
                .http
                .post(self.endpoint("/api/messages/media"))
                .timeout(Duration::from_secs(180))
                .multipart(form);

            return self.send_api_json(builder).await;
        }

        // Chunked upload for files > 2 MB
        let effective_upload_id = upload_id
            .filter(|id| !id.trim().is_empty() && id.len() >= 8)
            .unwrap_or_else(|| {
                let millis = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                format!("up-{millis}")
            });
        let total_chunks = ((file_size + CHUNK_SIZE_BYTES as u64 - 1) / CHUNK_SIZE_BYTES as u64) as usize;

        for chunk_index in 0..total_chunks {
            let offset = (chunk_index as u64) * (CHUNK_SIZE_BYTES as u64);
            let to_read = ((file_size - offset).min(CHUNK_SIZE_BYTES as u64)) as usize;
            let path_for_chunk = file_path.to_path_buf();

            let chunk_bytes = tokio::task::spawn_blocking(move || -> std::io::Result<Vec<u8>> {
                use std::io::{Read, Seek, SeekFrom};
                let mut f = std::fs::File::open(&path_for_chunk)?;
                f.seek(SeekFrom::Start(offset))?;
                let mut buf = vec![0u8; to_read];
                f.read_exact(&mut buf)?;
                Ok(buf)
            })
            .await
            .map_err(|err| ApiError::Api(format!("Failed to read file chunk: {err}")))?
            .map_err(|err| ApiError::Api(format!("Failed to read file chunk: {err}")))?;

            let req = self
                .http
                .post(self.endpoint("/api/messages/media/chunk"))
                .timeout(Duration::from_secs(120))
                .header(CONTENT_TYPE, "application/octet-stream")
                .header("X-Upload-Id", &effective_upload_id)
                .header("X-Chunk-Index", chunk_index.to_string())
                .header("X-Total-Chunks", total_chunks.to_string())
                .body(chunk_bytes);

            if let Err(err) = self.send_api_ack(req).await {
                // Best-effort cleanup of abandoned server chunks
                let cleanup_url = format!(
                    "{}/api/messages/media/chunk?uploadId={}",
                    self.base_url(),
                    urlencoding::encode(&effective_upload_id)
                );
                let _ = self.send_api_ack(self.http.delete(cleanup_url)).await;
                return Err(err);
            }

            if let Some(tx) = &progress_tx {
                let pct = (((chunk_index + 1) as f32 / total_chunks as f32) * 90.0).min(90.0);
                let _ = tx.send((
                    pct,
                    format!("Uploading chunk {}/{}…", chunk_index + 1, total_chunks),
                ));
            }
        }

        if let Some(tx) = &progress_tx {
            let _ = tx.send((94.0, "Assembling & sending to WhatsApp…".to_string()));
        }

        let mut complete_body = json!({
            "uploadId": effective_upload_id,
            "chatId": chat_id,
            "fileName": file_name,
            "mimetype": mime,
            "totalChunks": total_chunks,
        });
        if let Some(cap) = caption.filter(|s| !s.trim().is_empty()) {
            complete_body["caption"] = Value::String(cap);
        }
        if let Some(reply_id) = reply_to_message_id {
            complete_body["replyToMessageId"] = Value::String(reply_id);
        }

        let complete_req = self
            .http
            .post(self.endpoint("/api/messages/media/complete"))
            .timeout(Duration::from_secs(300))
            .json(&complete_body);

        self.send_api_json(complete_req).await
    }
}

fn extract_error_message(body: &str, status: u16) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(msg) = value.get("message").and_then(Value::as_str) {
            return msg.to_string();
        }
        if let Some(msg) = value.get("error").and_then(Value::as_str) {
            return msg.to_string();
        }
    }
    format!("HTTP {status}")
}

fn guess_mime_from_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("mp4") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("ogg") | Some("opus") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("pdf") => "application/pdf",
        Some("txt") => "text/plain",
        Some("zip") => "application/zip",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_header_roundtrip() {
        let client = ApiClient::new("https://pesan-pesan-yang-dijanjikan.achmad128.my.id/").unwrap();
        client.set_cookie_header("better-auth.session_token=abc123; foo=bar");
        assert_eq!(
            client.cookie_header(),
            "better-auth.session_token=abc123; foo=bar"
        );
        client.clear_cookies();
        assert_eq!(client.cookie_header(), "");
    }
}

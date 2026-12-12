use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use whatsapp_api::media_cache_dir;

#[derive(Clone, Debug)]
pub enum MediaEntry {
    Loading,
    Ready(PathBuf),
    Failed(String),
}

fn sanitize_id(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn extension_for_media(content_type: Option<&str>, file_name: Option<&str>) -> &'static str {
    if let Some(name) = file_name
        && let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str())
    {
        match ext.to_ascii_lowercase().as_str() {
            "jpg" | "jpeg" => return "jpg",
            "png" => return "png",
            "webp" => return "webp",
            "gif" => return "gif",
            "mp4" => return "mp4",
            "ogg" => return "ogg",
            "mp3" => return "mp3",
            "wav" => return "wav",
            "m4a" => return "m4a",
            "pdf" => return "pdf",
            "txt" => return "txt",
            "zip" => return "zip",
            _ => {}
        }
    }

    let mime = content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "video/mp4" => "mp4",
        "audio/ogg" | "audio/opus" => "ogg",
        "audio/mpeg" => "mp3",
        "audio/wav" => "wav",
        "audio/mp4" => "m4a",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "application/zip" => "zip",
        _ => "bin",
    }
}

pub fn find_existing_cached_media(message_id: &str) -> Option<PathBuf> {
    let dir = media_cache_dir()?;
    let prefix = format!("{}.", sanitize_id(message_id));
    let entries = fs::read_dir(&dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy().starts_with(&prefix) {
            return Some(entry.path());
        }
    }
    None
}

pub fn save_media_to_cache(
    message_id: &str,
    bytes: &[u8],
    content_type: &str,
    file_name: Option<&str>,
) -> std::io::Result<PathBuf> {
    let dir = media_cache_dir().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "Unable to resolve local cache directory",
        )
    })?;
    fs::create_dir_all(&dir)?;
    let ext = extension_for_media(Some(content_type), file_name);
    let path = dir.join(format!("{}.{}", sanitize_id(message_id), ext));
    fs::write(&path, bytes)?;
    Ok(path)
}

pub fn format_file_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

pub fn open_path_in_windows(path: &Path) -> std::io::Result<()> {
    Command::new("cmd")
        .args(["/C", "start", "", &path.to_string_lossy()])
        .spawn()?;
    Ok(())
}

pub fn is_image_file_path(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp"
    )
}

pub fn save_clipboard_image_temp(
    id: u64,
    format: gpui_kit::ImageFormat,
    bytes: &[u8],
) -> std::io::Result<PathBuf> {
    let base = media_cache_dir().unwrap_or_else(std::env::temp_dir);
    let staged_dir = base.join("staged");
    fs::create_dir_all(&staged_dir)?;
    let ext = match format {
        gpui_kit::ImageFormat::Png => "png",
        gpui_kit::ImageFormat::Jpeg => "jpg",
        gpui_kit::ImageFormat::Webp => "webp",
        gpui_kit::ImageFormat::Gif => "gif",
        gpui_kit::ImageFormat::Svg => "svg",
        gpui_kit::ImageFormat::Bmp => "bmp",
        gpui_kit::ImageFormat::Tiff => "tiff",
        gpui_kit::ImageFormat::Ico => "ico",
        _ => "png",
    };
    let file_name = format!("clipboard-{id}.{ext}");
    let path = staged_dir.join(file_name);
    fs::write(&path, bytes)?;
    Ok(path)
}

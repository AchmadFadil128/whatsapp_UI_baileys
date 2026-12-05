use std::fs;
use std::path::PathBuf;

use directories::ProjectDirs;
use serde::{Deserialize, Serialize};

pub const DEFAULT_SERVER_URL: &str = "https://pesan-pesan-yang-dijanjikan.achmad128.my.id";

pub fn normalize_server_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        DEFAULT_SERVER_URL.to_string()
    } else {
        trimmed.to_string()
    }
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppConfig {
    pub server_url: String,
    pub dark_mode: bool,
    #[serde(default)]
    pub privacy_blur: bool,
    #[serde(default)]
    pub presence_available: bool,
    #[serde(default = "default_true")]
    pub notifications_enabled: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            server_url: DEFAULT_SERVER_URL.to_string(),
            dark_mode: true,
            privacy_blur: false,
            presence_available: false,
            notifications_enabled: true,
        }
    }
}

pub fn media_cache_dir() -> Option<PathBuf> {
    app_data_dir().map(|dir| dir.join("cache").join("media"))
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredSession {
    pub server_url: String,
    pub cookie_header: String,
}

fn app_data_dir() -> Option<PathBuf> {
    ProjectDirs::from("id", "achmad128", "whatsapp-homelab-gpui")
        .map(|dirs| dirs.data_local_dir().to_path_buf())
}

impl AppConfig {
    fn path() -> Option<PathBuf> {
        app_data_dir().map(|dir| dir.join("config.json"))
    }

    pub fn load_or_default() -> Self {
        let Some(path) = Self::path() else {
            return Self::default();
        };
        let Ok(bytes) = fs::read(&path) else {
            return Self::default();
        };
        let mut parsed: Self = serde_json::from_slice(&bytes).unwrap_or_default();
        parsed.server_url = normalize_server_url(&parsed.server_url);
        parsed
    }

    pub fn save(&self) -> std::io::Result<()> {
        let Some(path) = Self::path() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_vec_pretty(self)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        fs::write(path, json)
    }
}

impl StoredSession {
    fn path() -> Option<PathBuf> {
        app_data_dir().map(|dir| dir.join("session.json"))
    }

    pub fn load() -> Option<Self> {
        let path = Self::path()?;
        let bytes = fs::read(path).ok()?;
        let mut session: Self = serde_json::from_slice(&bytes).ok()?;
        session.server_url = normalize_server_url(&session.server_url);
        if session.cookie_header.trim().is_empty() {
            return None;
        }
        Some(session)
    }

    pub fn save(&self) -> std::io::Result<()> {
        let Some(path) = Self::path() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_vec_pretty(self)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        fs::write(path, json)
    }

    pub fn clear() -> std::io::Result<()> {
        let Some(path) = Self::path() else {
            return Ok(());
        };
        if path.exists() {
            fs::remove_file(path)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_trailing_slashes_and_blank_urls() {
        assert_eq!(
            normalize_server_url(" https://pesan-pesan-yang-dijanjikan.achmad128.my.id/ "),
            DEFAULT_SERVER_URL
        );
        assert_eq!(normalize_server_url("   "), DEFAULT_SERVER_URL);
        assert_eq!(
            normalize_server_url("http://localhost:3000///"),
            "http://localhost:3000"
        );
    }

    #[test]
    fn app_config_defaults_legacy_json_fields() {
        let legacy = r#"{"server_url":"https://example.com","dark_mode":false}"#;
        let parsed: AppConfig = serde_json::from_str(legacy).unwrap();
        assert!(!parsed.dark_mode);
        assert!(!parsed.privacy_blur);
        assert!(!parsed.presence_available);
        assert!(parsed.notifications_enabled);
    }
}

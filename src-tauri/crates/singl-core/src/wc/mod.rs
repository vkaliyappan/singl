//! Windchill REST (OData) client: a Postman/Bruno-style workbench over the
//! Windchill REST Services of one or more environments.
//!
//! There is no OAuth client: calls ride on the user's own SSO session. The user
//! signs in once per environment in a headed browser ([`session`]); the saved
//! cookies for the Windchill host are sent as a `Cookie` header, and write calls
//! get a `CSRF_NONCE` header fetched from `PTC/GetCSRFToken()` ([`client`]).
//!
//! - [`store`]: environments, collections of saved requests, call history (SQLite).
//! - [`catalog`]: domains and their services, from Windchill's own OpenAPI docs.
//! - [`vars`]: `{{variable}}` templating and JSON-path extraction for chaining.
//! - [`runner`]: resolves a request, sends it, records history, applies extracts;
//!   also runs whole collections in order.
//!
//! The app (Tauri commands) and the `wc-mcp` server both sit on [`Wc`].

pub mod catalog;
pub mod client;
pub mod runner;
pub mod session;
pub mod store;
pub mod tools;
pub mod vars;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

/// What the app and the MCP server need to work: the database and the folder
/// next to it that holds sessions and the catalog cache.
#[derive(Clone)]
pub struct Wc {
  pub pool: SqlitePool,
  pub data_dir: PathBuf,
}

impl Wc {
  pub fn new(pool: SqlitePool, data_dir: impl Into<PathBuf>) -> Self {
    Self { pool, data_dir: data_dir.into() }
  }

  pub fn root(&self) -> PathBuf {
    self.data_dir.join("wc")
  }
}

/// One row of a key/value table: query or path parameters, headers, variables.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct KeyValue {
  pub key: String,
  pub value: String,
  #[serde(default = "yes")]
  pub enabled: bool,
  /// For request parameters: "query" (default) or "path" (fills `{key}` in the URL).
  #[serde(skip_serializing_if = "String::is_empty")]
  pub r#in: String,
  #[serde(skip_serializing_if = "String::is_empty")]
  pub description: String,
}

fn yes() -> bool {
  true
}

impl KeyValue {
  pub fn new(key: &str, value: &str) -> Self {
    Self { key: key.into(), value: value.into(), enabled: true, ..Default::default() }
  }

  pub fn is_path(&self) -> bool {
    self.r#in.eq_ignore_ascii_case("path")
  }
}

/// Pulls a value out of a response into a variable after a call ("chaining").
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Extract {
  /// Variable to set.
  pub var: String,
  /// JSON path into the response body (`value[0].ID`, `$.Number`), or
  /// `header:<Name>` for a response header, or `status`.
  pub path: String,
  #[serde(default = "yes")]
  pub enabled: bool,
}

/// File-name-safe form of an id.
pub(crate) fn file_stem(id: &str) -> String {
  id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

pub(crate) fn ensure_dir(dir: &Path) -> std::io::Result<()> {
  std::fs::create_dir_all(dir)
}

/// The base URL as stored: trimmed, no trailing slash.
pub fn normalize_base(base: &str) -> String {
  base.trim().trim_end_matches('/').to_string()
}

/// `{base}/servlet/odata`.
pub fn odata_root(base: &str) -> String {
  format!("{}/servlet/odata", normalize_base(base))
}

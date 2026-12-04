//! Azure DevOps Wiki REST API (api-version 7.1) with the PAT from Settings.

use std::time::Duration;

use base64::Engine;
use reqwest::header::{CONTENT_TYPE, ETAG, IF_MATCH};
use reqwest::{Method, RequestBuilder, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqlitePool;

use super::paths::{WikiTarget, parse_url};
use crate::{CoreError, Result, db};

const API: &str = "7.1";
const TIMEOUT: Duration = Duration::from_secs(60);

/// The wiki itself (`GET _apis/wiki/wikis/{wiki}`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiInfo {
  #[serde(default)]
  pub id: String,
  #[serde(default)]
  pub name: String,
  /// `projectWiki` or `codeWiki`.
  #[serde(default, rename = "type")]
  pub kind: String,
  #[serde(default)]
  pub repository_id: String,
  #[serde(default)]
  pub mapped_path: String,
  #[serde(default)]
  pub versions: Vec<WikiVersion>,
  #[serde(default)]
  pub remote_url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WikiVersion {
  #[serde(default)]
  pub version: String,
}

impl WikiInfo {
  /// The branch pages live on (`wikiMaster` for project wikis).
  pub fn branch(&self) -> &str {
    self.versions.first().map(|v| v.version.as_str()).filter(|v| !v.is_empty()).unwrap_or("wikiMaster")
  }

  fn is_code_wiki(&self) -> bool {
    self.kind.eq_ignore_ascii_case("codeWiki")
  }
}

/// A page as the API returns it; `sub_pages` is filled with `recursionLevel=full`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemotePage {
  #[serde(default)]
  pub id: i64,
  #[serde(default)]
  pub path: String,
  #[serde(default)]
  pub order: Option<i64>,
  #[serde(default)]
  pub git_item_path: Option<String>,
  #[serde(default)]
  pub content: Option<String>,
  #[serde(default)]
  pub sub_pages: Vec<RemotePage>,
}

#[derive(Clone)]
pub struct Client {
  http: reqwest::Client,
  auth: String,
  pub target: WikiTarget,
  /// Set by [`Client::info`]; code wikis need the branch on every page call.
  info: Option<WikiInfo>,
}

impl Client {
  /// The wiki URL and PAT saved in Settings.
  pub async fn connect(pool: &SqlitePool) -> Result<Self> {
    let url = db::settings::azure_wiki_url(pool)
      .await?
      .ok_or_else(|| CoreError::Invalid("No Azure DevOps wiki URL is set. Add it in Settings → Azure DevOps Wiki.".into()))?;
    let pat = db::settings::azure_pat_token(pool)
      .await?
      .ok_or_else(|| CoreError::Invalid("No Azure DevOps PAT is set. Add one in Settings (it needs Wiki Read & Write).".into()))?;
    Self::new(&url, &pat)
  }

  pub fn new(url: &str, pat: &str) -> Result<Self> {
    let target = parse_url(url)?;
    let http = reqwest::Client::builder()
      .timeout(TIMEOUT)
      .build()
      .map_err(|e| CoreError::Invalid(format!("HTTP client: {e}")))?;
    let auth = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!(":{pat}")));
    Ok(Self { http, auth, target, info: None })
  }

  /// Loads the wiki's metadata and remembers it for later calls.
  pub async fn info(&mut self) -> Result<WikiInfo> {
    let url = self.url("", &[])?;
    let info: WikiInfo = json_of(self.send(self.req(Method::GET, url)).await?).await?;
    self.info = Some(info.clone());
    Ok(info)
  }

  fn url(&self, tail: &str, query: &[(&str, &str)]) -> Result<Url> {
    let raw = format!("{}/_apis/wiki/wikis/{}{tail}", self.target.prefix, segment(&self.target.wiki));
    self.with_query(&raw, query, true)
  }

  fn with_query(&self, raw: &str, query: &[(&str, &str)], version: bool) -> Result<Url> {
    let mut url = Url::parse(raw).map_err(|e| CoreError::Invalid(format!("Bad wiki URL: {e}")))?;
    {
      let mut q = url.query_pairs_mut();
      for (k, v) in query {
        q.append_pair(k, v);
      }
      if version {
        if let Some(info) = self.info.as_ref().filter(|i| i.is_code_wiki()) {
          q.append_pair("versionDescriptor.version", info.branch());
          q.append_pair("versionDescriptor.versionType", "branch");
        }
      }
      q.append_pair("api-version", API);
    }
    Ok(url)
  }

  fn req(&self, method: Method, url: Url) -> RequestBuilder {
    self.http.request(method, url).header("Authorization", &self.auth).header("Accept", "application/json")
  }

  async fn send(&self, req: RequestBuilder) -> Result<Response> {
    let res = req.send().await.map_err(|e| CoreError::Invalid(format!("Azure DevOps: {e}")))?;
    let status = res.status();
    // A rejected PAT gets the sign-in page with 203 instead of a 401.
    if status == StatusCode::NON_AUTHORITATIVE_INFORMATION || status == StatusCode::UNAUTHORIZED {
      return Err(CoreError::Invalid(
        "Azure DevOps rejected the PAT. Check it in Settings: it must be valid for this organization and have Wiki (Read & Write) scope.".into(),
      ));
    }
    if status.is_success() {
      return Ok(res);
    }
    let body = res.text().await.unwrap_or_default();
    let message = serde_json::from_str::<Value>(&body)
      .ok()
      .and_then(|v| v.get("message").and_then(Value::as_str).map(String::from))
      .unwrap_or_else(|| body.chars().take(300).collect());
    if status == StatusCode::PRECONDITION_FAILED {
      return Err(CoreError::Invalid(format!(
        "CONFLICT: the page changed in Azure DevOps since it was last synced. Sync, review the changes, then publish again. ({message})"
      )));
    }
    if status == StatusCode::NOT_FOUND {
      return Err(CoreError::NotFound(format!("Azure DevOps: not found. {message}")));
    }
    Err(CoreError::Invalid(format!("Azure DevOps {}: {message}", status.as_u16())))
  }

  /// The whole page tree; the root is `/`.
  pub async fn tree(&self) -> Result<RemotePage> {
    let url = self.url("/pages", &[("path", "/"), ("recursionLevel", "full")])?;
    json_of(self.send(self.req(Method::GET, url)).await?).await
  }

  /// A page's markdown and version (ETag).
  pub async fn page(&self, id: i64) -> Result<(RemotePage, String)> {
    let url = self.url(&format!("/pages/{id}"), &[("includeContent", "true")])?;
    let res = self.send(self.req(Method::GET, url)).await?;
    let etag = etag_of(&res);
    let page: RemotePage = json_of(res).await?;
    if !etag.is_empty() {
      return Ok((page, etag));
    }
    // Older servers leave the ETag off the by-id route; the by-path one has it.
    self.page_by_path(&page.path).await
  }

  pub async fn page_by_path(&self, path: &str) -> Result<(RemotePage, String)> {
    let url = self.url("/pages", &[("path", path), ("includeContent", "true")])?;
    let res = self.send(self.req(Method::GET, url)).await?;
    let etag = etag_of(&res);
    Ok((json_of(res).await?, etag))
  }

  /// Creates (no `etag`) or updates a page. Returns the page and its new version.
  pub async fn put_page(&self, path: &str, content: &str, etag: Option<&str>, comment: &str) -> Result<(RemotePage, String)> {
    let mut q = vec![("path", path)];
    if !comment.is_empty() {
      q.push(("comment", comment));
    }
    let url = self.url("/pages", &q)?;
    let mut req = self.req(Method::PUT, url).json(&json!({ "content": content }));
    if let Some(etag) = etag.filter(|e| !e.is_empty()) {
      req = req.header(IF_MATCH, etag);
    }
    let res = self.send(req).await?;
    let etag = etag_of(&res);
    Ok((json_of(res).await?, etag))
  }

  /// Deletes a page and its sub-pages.
  pub async fn delete_page(&self, path: &str, comment: &str) -> Result<()> {
    let mut q = vec![("path", path)];
    if !comment.is_empty() {
      q.push(("comment", comment));
    }
    let url = self.url("/pages", &q)?;
    self.send(self.req(Method::DELETE, url)).await?;
    Ok(())
  }

  /// Moves or renames a page (with its sub-pages); `order` places it among its new siblings.
  pub async fn move_page(&self, path: &str, new_path: &str, order: Option<i64>, comment: &str) -> Result<()> {
    let mut q = Vec::new();
    if !comment.is_empty() {
      q.push(("comment", comment));
    }
    let url = self.url("/pagemoves", &q)?;
    let mut body = json!({ "path": path, "newPath": new_path });
    if let Some(order) = order {
      body["newOrder"] = json!(order);
    }
    self.send(self.req(Method::POST, url).json(&body)).await?;
    Ok(())
  }

  /// Uploads a file to the wiki's `.attachments` folder; returns its wiki path.
  pub async fn upload_attachment(&self, name: &str, bytes: &[u8]) -> Result<String> {
    let url = self.url("/attachments", &[("name", name)])?;
    let body = base64::engine::general_purpose::STANDARD.encode(bytes);
    let res = self.send(self.req(Method::PUT, url).header(CONTENT_TYPE, "application/octet-stream").body(body)).await?;
    let v: Value = json_of(res).await?;
    Ok(v.get("path").and_then(Value::as_str).map(String::from).unwrap_or_else(|| format!("/.attachments/{name}")))
  }

  fn attachment_url(&self, name: &str, download: bool) -> Result<Url> {
    let info = self.info.as_ref().ok_or_else(|| CoreError::Invalid("Wiki info not loaded.".into()))?;
    let base = info.mapped_path.trim_end_matches('/');
    let path = format!("{base}/.attachments/{name}");
    let raw = format!("{}/_apis/git/repositories/{}/items", self.target.prefix, segment(&info.repository_id));
    let mut q = vec![
      ("path", path.as_str()),
      ("versionDescriptor.version", info.branch()),
      ("versionDescriptor.versionType", "branch"),
    ];
    if download {
      q.extend([("download", "true"), ("resolveLfs", "true"), ("$format", "octetStream")]);
    }
    self.with_query(&raw, &q, false)
  }

  /// Whether `/.attachments/{name}` is in the wiki's git repository (metadata only, no download).
  pub async fn attachment_exists(&self, name: &str) -> Result<bool> {
    let url = self.attachment_url(name, false)?;
    match self.send(self.req(Method::GET, url)).await {
      Ok(_) => Ok(true),
      Err(CoreError::NotFound(_)) => Ok(false),
      Err(e) => Err(e),
    }
  }

  /// Downloads `/.attachments/{name}` from the wiki's git repository.
  pub async fn download_attachment(&self, name: &str) -> Result<Vec<u8>> {
    let url = self.attachment_url(name, true)?;
    let res = self.send(self.http.get(url).header("Authorization", &self.auth)).await?;
    let bytes = res.bytes().await.map_err(|e| CoreError::Invalid(format!("Azure DevOps: {e}")))?;
    Ok(bytes.to_vec())
  }
}

fn etag_of(res: &Response) -> String {
  res.headers().get(ETAG).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string()
}

async fn json_of<T: for<'de> Deserialize<'de>>(res: Response) -> Result<T> {
  let text = res.text().await.map_err(|e| CoreError::Invalid(format!("Azure DevOps: {e}")))?;
  serde_json::from_str(&text).map_err(|e| CoreError::Invalid(format!("Azure DevOps sent an unexpected reply ({e}).")))
}

/// Percent-encodes one URL path segment.
fn segment(s: &str) -> String {
  s.bytes()
    .map(|b| match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
      _ => format!("%{b:02X}"),
    })
    .collect()
}

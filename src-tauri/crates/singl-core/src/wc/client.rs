//! HTTP to one Windchill environment with the saved SSO session.
//!
//! - Cookies: only the saved cookies for the Windchill host, and only on URLs
//!   of that host; a request to another host goes without them.
//! - CSRF: write methods get a `CSRF_NONCE` header from `PTC/GetCSRFToken()`
//!   (cached per environment), unless the request sets one. Windchill answers a
//!   stale nonce with 400 `INVALID_NONCE`; that is retried once with a fresh one.
//! - Expiry: Windchill does not answer 401 when the session is gone; the SSO
//!   gateway returns its HTML sign-in form with 200. An HTML answer from
//!   `/servlet/` is therefore reported as an expired session.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::Method;
use serde::Serialize;
use serde_json::Value;

use super::store::WcEnvironment;
use super::{KeyValue, Wc, session};
use crate::{CoreError, Result};

pub const NONCE_HEADER: &str = "CSRF_NONCE";
const TIMEOUT: Duration = Duration::from_secs(300);

/// Nonces by environment id.
static NONCES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn cached_nonce(env_id: &str) -> Option<String> {
  NONCES.lock().unwrap_or_else(|e| e.into_inner()).as_ref()?.get(env_id).cloned()
}

fn store_nonce(env_id: &str, nonce: &str) {
  NONCES.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(env_id.into(), nonce.into());
}

/// Drops the cached nonce (new login, logout).
pub fn forget_nonce(env_id: &str) {
  if let Some(m) = NONCES.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
    m.remove(env_id);
  }
}

/// Whether `method` changes data and so needs a CSRF nonce.
pub fn is_write(method: &str) -> bool {
  !matches!(method.to_uppercase().as_str(), "GET" | "HEAD" | "OPTIONS")
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawResponse {
  pub status: u16,
  pub status_text: String,
  pub headers: Vec<KeyValue>,
  pub body: String,
  pub duration_ms: i64,
  /// The URL that answered (after redirects).
  pub final_url: String,
  /// The SSO page came back instead of data.
  pub session_expired: bool,
  /// A `CSRF_NONCE` header was added (or refreshed) for this call.
  pub csrf_added: bool,
}

impl RawResponse {
  pub fn header(&self, name: &str) -> Option<&str> {
    self.headers.iter().find(|h| h.key.eq_ignore_ascii_case(name)).map(|h| h.value.as_str())
  }

  pub fn json(&self) -> Option<Value> {
    serde_json::from_str(&self.body).ok()
  }
}

pub struct WcClient {
  pub env: WcEnvironment,
  state: Value,
  http: reqwest::Client,
}

impl WcClient {
  /// A client with the environment's saved login; errors when there is none.
  pub async fn connect(wc: &Wc, env: &WcEnvironment) -> Result<Self> {
    let state = session::load_state(wc, env)?;
    let http = reqwest::Client::builder()
      .timeout(TIMEOUT)
      .build()
      .map_err(|e| CoreError::Invalid(format!("HTTP client: {e}")))?;
    Ok(Self { env: env.clone(), state, http })
  }

  pub fn base(&self) -> &str {
    &self.env.base_url
  }

  /// Turns a path (`/servlet/odata/...`) or absolute URL into an absolute URL.
  pub fn absolute(&self, url: &str) -> String {
    let url = url.trim();
    if url.starts_with("http://") || url.starts_with("https://") {
      url.to_string()
    } else if let Some(rest) = url.strip_prefix('/') {
      // "/Windchill/servlet/…" and "/servlet/…" both work.
      let base = self.base();
      let base_path = base.split_once("://").and_then(|(_, r)| r.find('/').map(|i| &r[i..])).unwrap_or("");
      if !base_path.is_empty() && url.starts_with(base_path) && url[base_path.len()..].starts_with('/') {
        let origin = &base[..base.len() - base_path.len()];
        format!("{origin}{url}")
      } else {
        format!("{base}/{rest}")
      }
    } else {
      format!("{}/{url}", self.base())
    }
  }

  fn same_host(&self, url: &str) -> bool {
    crate::uitest::session::host_of(url) == crate::uitest::session::host_of(self.base())
  }

  /// Sends one request. `headers` are sent as given (disabled rows skipped);
  /// write methods get a nonce unless `CSRF_NONCE` is among them.
  pub async fn send(&self, method: &str, url: &str, headers: &[KeyValue], body: Option<&str>) -> Result<RawResponse> {
    let url = self.absolute(url);
    let method_up = method.trim().to_uppercase();
    let user_nonce = headers.iter().any(|h| h.enabled && h.key.eq_ignore_ascii_case(NONCE_HEADER) && !h.value.trim().is_empty());
    let wants_nonce = is_write(&method_up) && !user_nonce && self.same_host(&url);

    let mut nonce = if wants_nonce { Some(self.nonce(false).await?) } else { None };
    let mut resp = self.send_once(&method_up, &url, headers, body, nonce.as_deref()).await?;
    if wants_nonce && resp.status == 400 && resp.body.contains("INVALID_NONCE") {
      nonce = Some(self.nonce(true).await?);
      resp = self.send_once(&method_up, &url, headers, body, nonce.as_deref()).await?;
    }
    resp.csrf_added = nonce.is_some();
    Ok(resp)
  }

  async fn send_once(&self, method: &str, url: &str, headers: &[KeyValue], body: Option<&str>, nonce: Option<&str>) -> Result<RawResponse> {
    let m = Method::from_bytes(method.as_bytes()).map_err(|_| CoreError::Invalid(format!("Unsupported method \"{method}\".")))?;
    let mut req = self.http.request(m, url);
    let mut has_accept = false;
    let mut has_ct = false;
    for h in headers.iter().filter(|h| h.enabled && !h.key.trim().is_empty()) {
      if h.key.eq_ignore_ascii_case("cookie") {
        continue;
      }
      has_accept |= h.key.eq_ignore_ascii_case("accept");
      has_ct |= h.key.eq_ignore_ascii_case("content-type");
      req = req.header(h.key.trim(), h.value.as_str());
    }
    if !has_accept {
      req = req.header("Accept", "application/json");
    }
    if let Some(n) = nonce {
      req = req.header(NONCE_HEADER, n);
    }
    if self.same_host(url) {
      if let Some(c) = session::cookie_header(&self.state, url) {
        req = req.header("Cookie", c);
      }
    }
    if let Some(b) = body.filter(|b| !b.trim().is_empty()) {
      if !has_ct {
        req = req.header("Content-Type", "application/json");
      }
      req = req.body(b.to_string());
    }

    let started = Instant::now();
    let resp = req.send().await.map_err(|e| CoreError::Invalid(format!("Request failed: {}", describe(&e))))?;
    let status = resp.status();
    let final_url = resp.url().to_string();
    let headers: Vec<KeyValue> = resp
      .headers()
      .iter()
      .filter(|(k, _)| !k.as_str().eq_ignore_ascii_case("set-cookie"))
      .map(|(k, v)| KeyValue::new(k.as_str(), &String::from_utf8_lossy(v.as_bytes())))
      .collect();
    let body = resp.text().await.map_err(|e| CoreError::Invalid(format!("Reading the response failed: {e}")))?;
    let duration_ms = started.elapsed().as_millis() as i64;
    let ct = headers.iter().find(|h| h.key.eq_ignore_ascii_case("content-type")).map(|h| h.value.to_lowercase()).unwrap_or_default();
    let session_expired = self.same_host(url)
      && url.contains("/servlet/")
      && (status.as_u16() == 401 || (ct.starts_with("text/html") && looks_like_sso(&body)));
    Ok(RawResponse {
      status: status.as_u16(),
      status_text: status.canonical_reason().unwrap_or_default().to_string(),
      headers,
      body,
      duration_ms,
      final_url,
      session_expired,
      csrf_added: false,
    })
  }

  /// The environment's CSRF nonce, fetched when not cached or when `fresh`.
  pub async fn nonce(&self, fresh: bool) -> Result<String> {
    if !fresh {
      if let Some(n) = cached_nonce(&self.env.id) {
        return Ok(n);
      }
    }
    let url = format!("{}/PTC/GetCSRFToken()", super::odata_root(self.base()));
    let resp = self.send_once("GET", &url, &[], None, None).await?;
    if resp.session_expired {
      return Err(expired(&self.env.name));
    }
    let nonce = resp
      .json()
      .and_then(|v| v.get("NonceValue").and_then(Value::as_str).map(String::from))
      .ok_or_else(|| CoreError::Invalid(format!("Could not get a CSRF token (HTTP {}): {}", resp.status, snippet(&resp.body))))?;
    store_nonce(&self.env.id, &nonce);
    Ok(nonce)
  }

  /// Whether the saved login still reaches Windchill.
  pub async fn check(&self) -> Result<bool> {
    let resp = self.send_once("GET", &format!("{}/", super::odata_root(self.base())), &[], None, None).await?;
    // A server outage says nothing about the login.
    if resp.status >= 500 {
      return Err(CoreError::Invalid(format!("Windchill is not answering (HTTP {} {}). Try again later.", resp.status, resp.status_text)));
    }
    Ok(!resp.session_expired && resp.status < 400 && resp.json().is_some())
  }

  /// GET that must answer JSON; session expiry and HTTP errors become errors.
  pub async fn get_json(&self, url: &str) -> Result<Value> {
    let resp = self.send("GET", url, &[], None).await?;
    if resp.session_expired {
      return Err(expired(&self.env.name));
    }
    if resp.status >= 400 {
      return Err(CoreError::Invalid(format!("HTTP {} from {}: {}", resp.status, url, snippet(&resp.body))));
    }
    resp.json().ok_or_else(|| CoreError::Invalid(format!("Windchill did not answer JSON for {url}: {}", snippet(&resp.body))))
  }
}

pub fn expired(env_name: &str) -> CoreError {
  CoreError::Invalid(format!("The Windchill session for \"{env_name}\" has expired. Log in again."))
}

fn looks_like_sso(body: &str) -> bool {
  let b = body.to_lowercase();
  ["samlrequest", "samlresponse", "pingfed", "/idp/", "login.microsoftonline", "<form", "shibboleth"].iter().any(|m| b.contains(m))
}

fn describe(e: &reqwest::Error) -> String {
  use std::error::Error;
  let mut msg = e.to_string();
  let mut src = e.source();
  while let Some(s) = src {
    msg.push_str(": ");
    msg.push_str(&s.to_string());
    src = s.source();
  }
  msg
}

/// The first part of a body, for error messages.
pub fn snippet(body: &str) -> String {
  let t = body.trim();
  // Windchill's OData errors: { "error": { "code", "message" } }
  if let Ok(v) = serde_json::from_str::<Value>(t) {
    if let Some(m) = v.pointer("/error/message").and_then(Value::as_str) {
      let code = v.pointer("/error/code").and_then(Value::as_str).unwrap_or_default();
      return if code.is_empty() { m.to_string() } else { format!("{code}: {m}") };
    }
  }
  // HTML error pages: their <title> says it.
  let lower = t.to_lowercase();
  if let (Some(a), Some(b)) = (lower.find("<title>"), lower.find("</title>")) {
    if b > a + 7 {
      return t[a + 7..b].trim().to_string();
    }
  }
  t.chars().take(300).collect()
}

#[cfg(test)]
mod tests {
  use super::*;

  fn client(base: &str) -> WcClient {
    WcClient {
      env: WcEnvironment {
        id: "e".into(),
        name: "test".into(),
        base_url: base.into(),
        api_version: String::new(),
        protected: false,
        enabled: true,
        variables: vec![],
        position: 0,
        created_at: 0,
        updated_at: 0,
      },
      state: serde_json::json!({ "cookies": [] }),
      http: reqwest::Client::new(),
    }
  }

  #[test]
  fn urls_are_made_absolute() {
    let c = client("https://wc.example.com/Windchill");
    assert_eq!(c.absolute("/servlet/odata/"), "https://wc.example.com/Windchill/servlet/odata/");
    assert_eq!(c.absolute("/Windchill/servlet/odata/"), "https://wc.example.com/Windchill/servlet/odata/");
    assert_eq!(c.absolute("servlet/odata"), "https://wc.example.com/Windchill/servlet/odata");
    assert_eq!(c.absolute("https://x.com/a"), "https://x.com/a");
    assert!(c.same_host("https://WC.example.com/x"));
    assert!(!c.same_host("https://evil.example.com/x"));
  }

  #[test]
  fn writes_and_errors() {
    assert!(is_write("post") && is_write("PATCH") && is_write("DELETE"));
    assert!(!is_write("GET"));
    assert_eq!(snippet(r#"{"error":{"code":"INVALID_NONCE","message":"bad"}}"#), "INVALID_NONCE: bad");
    assert!(looks_like_sso("<html><form method=post action=https://x/idp/SSO.saml2>"));
  }
}

//! Sends a request the way the UI and the MCP server describe it: variables
//! filled in, path and query parameters applied, the call recorded in history,
//! and extracts written back as environment variables so the next request
//! can use them. [`run_collection`] does that for every request of a
//! collection in order, passing extracted values along (chaining).

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::client::{RawResponse, WcClient, is_write};
use super::store::{self, HistoryEntry, WcEnvironment, WcRequest};
use super::vars::{self, Vars};
use super::{Extract, KeyValue, Wc, odata_root, session};
use crate::{CoreError, Result};

/// A request to send: a saved one or an unsaved draft.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RequestSpec {
  pub method: String,
  pub url: String,
  pub query: Vec<KeyValue>,
  pub headers: Vec<KeyValue>,
  pub body: String,
  pub extracts: Vec<Extract>,
  /// Saved request this came from (history, collection variables).
  pub request_id: String,
  pub request_name: String,
  pub collection_id: String,
}

impl From<&WcRequest> for RequestSpec {
  fn from(r: &WcRequest) -> Self {
    Self {
      method: r.method.clone(),
      url: r.url.clone(),
      query: r.query.clone(),
      headers: r.headers.clone(),
      body: r.body.clone(),
      extracts: r.extracts.clone(),
      request_id: r.id.clone(),
      request_name: r.name.clone(),
      collection_id: r.collection_id.clone(),
    }
  }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
  pub history_id: i64,
  pub env_id: String,
  pub env_name: String,
  pub request_name: String,
  pub method: String,
  /// The URL as sent, variables filled in.
  pub url: String,
  /// Headers as sent (cookie and nonce values masked).
  pub request_headers: Vec<KeyValue>,
  pub request_body: String,
  #[serde(flatten)]
  pub response: RawResponse,
  /// Variables set by extracts.
  pub extracted: Vec<KeyValue>,
  /// Extracts whose path found nothing.
  pub extract_errors: Vec<String>,
  /// Set when the call could not be made (bad variable, no login, network).
  pub error: String,
}

impl RunResult {
  pub fn ok(&self) -> bool {
    self.error.is_empty() && !self.response.session_expired && self.response.status > 0 && self.response.status < 400
  }
}

pub struct RunOptions<'a> {
  /// "ui", "run" or "mcp".
  pub source: &'a str,
  /// Values set earlier in a collection run; they override stored variables.
  pub runtime: Option<&'a Vars>,
  /// Write extracted values back to the environment.
  pub persist_extracts: bool,
}

impl Default for RunOptions<'_> {
  fn default() -> Self {
    Self { source: "ui", runtime: None, persist_extracts: true }
  }
}

/// Variables for `env` (and a collection): stored values, then built-ins.
pub async fn variables(wc: &Wc, env: &WcEnvironment, collection_id: &str, runtime: Option<&Vars>) -> Result<Vars> {
  let mut v = Vars::new();
  vars::layer(&mut v, &env.variables);
  if !collection_id.is_empty() {
    if let Ok(c) = store::get_collection(&wc.pool, collection_id).await {
      vars::layer(&mut v, &c.variables);
    }
  }
  if let Some(rt) = runtime {
    v.extend(rt.iter().map(|(k, val)| (k.clone(), val.clone())));
  }
  v.insert("baseUrl".into(), env.base_url.clone());
  v.insert("odata".into(), odata_root(&env.base_url));
  v.insert("version".into(), if env.api_version.is_empty() { "v5".into() } else { env.api_version.clone() });
  Ok(v)
}

/// `encodeURIComponent`, keeping the characters OData queries read better with.
fn encode(s: &str) -> String {
  let mut out = String::with_capacity(s.len());
  for b in s.bytes() {
    match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' | b'$' | b',' | b':' | b'@' | b'/' => {
        out.push(b as char)
      }
      _ => out.push_str(&format!("%{b:02X}")),
    }
  }
  out
}

/// The URL to send: variables filled, `{name}` path parameters replaced, query appended.
pub fn build_url(spec: &RequestSpec, v: &Vars) -> Result<String> {
  let mut url = vars::render(spec.url.trim(), v)?;
  let mut missing = Vec::new();
  for p in spec.query.iter().filter(|p| p.enabled && p.is_path() && !p.key.trim().is_empty()) {
    let value = vars::render(&p.value, v)?;
    let ph = format!("{{{}}}", p.key.trim());
    if value.is_empty() {
      missing.push(p.key.trim().to_string());
    }
    // OData keys sit inside quotes ('{PartId}'), so a quote in a value is doubled.
    url = url.replace(&ph, &encode(&value.replace('\'', "''")));
  }
  if !missing.is_empty() {
    return Err(CoreError::Invalid(format!("Fill in the path parameter{}: {}.", if missing.len() > 1 { "s" } else { "" }, missing.join(", "))));
  }
  let query: Vec<String> = spec
    .query
    .iter()
    .filter(|p| p.enabled && !p.is_path() && !p.key.trim().is_empty())
    .map(|p| Ok(format!("{}={}", encode(p.key.trim()), encode(&vars::render(&p.value, v)?))))
    .collect::<Result<_>>()?;
  if !query.is_empty() {
    url.push(if url.contains('?') { '&' } else { '?' });
    url.push_str(&query.join("&"));
  }
  // Spaces typed into the URL itself (e.g. a $filter) must be encoded too.
  Ok(url.replace(' ', "%20"))
}

fn mask(headers: &[KeyValue]) -> Vec<KeyValue> {
  headers
    .iter()
    .map(|h| {
      let secret = ["cookie", "authorization", super::client::NONCE_HEADER].iter().any(|s| h.key.eq_ignore_ascii_case(s));
      KeyValue { value: if secret { "••••••".into() } else { h.value.clone() }, ..h.clone() }
    })
    .collect()
}

/// Sends one request against `env` and records it. Problems before the call
/// (unknown variable, no login) come back in `error`, not as `Err`, so they
/// land in history too; `Err` is only for database failures.
pub async fn execute(wc: &Wc, env: &WcEnvironment, spec: &RequestSpec, opts: &RunOptions<'_>) -> Result<RunResult> {
  let method = if spec.method.trim().is_empty() { "GET".to_string() } else { spec.method.trim().to_uppercase() };
  let mut result = RunResult {
    env_id: env.id.clone(),
    env_name: env.name.clone(),
    request_name: spec.request_name.clone(),
    method: method.clone(),
    url: spec.url.clone(),
    ..Default::default()
  };

  let prepared: Result<(String, Vec<KeyValue>, String)> = async {
    let v = variables(wc, env, &spec.collection_id, opts.runtime).await?;
    let url = build_url(spec, &v)?;
    let headers = spec
      .headers
      .iter()
      .filter(|h| h.enabled && !h.key.trim().is_empty())
      .map(|h| Ok(KeyValue { value: vars::render(&h.value, &v)?, ..h.clone() }))
      .collect::<Result<Vec<_>>>()?;
    let body = if spec.body.trim().is_empty() { String::new() } else { vars::render(&spec.body, &v)? };
    Ok((url, headers, body))
  }
  .await;

  match prepared {
    Err(e) => result.error = e.to_string(),
    Ok((url, headers, body)) => {
      result.request_body = body.clone();
      match WcClient::connect(wc, env).await {
        Err(e) => {
          result.url = url;
          result.request_headers = mask(&headers);
          result.error = e.to_string();
        }
        Ok(client) => {
          let url = client.absolute(&url);
          result.url = url.clone();
          let mut sent = headers.clone();
          match client.send(&method, &url, &headers, (!body.is_empty()).then_some(body.as_str())).await {
            Ok(resp) => {
              if resp.csrf_added {
                sent.push(KeyValue::new(super::client::NONCE_HEADER, "(added automatically)"));
              }
              if resp.session_expired {
                result.error = super::client::expired(&env.name).to_string();
                session::record_check(wc, &env.id, false);
              } else if url.contains("/servlet/") && resp.status < 400 {
                session::record_check(wc, &env.id, true);
              }
              result.response = resp;
            }
            Err(e) => result.error = e.to_string(),
          }
          result.request_headers = mask(&sent);
        }
      }
    }
  }

  if result.error.is_empty() && result.response.status < 400 {
    apply_extracts(&spec.extracts, &mut result);
    if opts.persist_extracts && !result.extracted.is_empty() {
      store::set_env_variables(&wc.pool, &env.id, &result.extracted).await?;
    }
  }

  let resp = &result.response;
  result.history_id = store::add_history(
    &wc.pool,
    &HistoryEntry {
      env_id: env.id.clone(),
      env_name: env.name.clone(),
      request_id: spec.request_id.clone(),
      request_name: spec.request_name.clone(),
      source: opts.source.to_string(),
      method: method.clone(),
      url: result.url.clone(),
      request_headers: serde_json::to_string(&result.request_headers).unwrap_or_default(),
      request_body: result.request_body.clone(),
      status: resp.status as i64,
      response_headers: serde_json::to_string(&resp.headers).unwrap_or_default(),
      response_body: resp.body.clone(),
      duration_ms: resp.duration_ms,
      error: result.error.clone(),
      ..Default::default()
    },
  )
  .await?;
  Ok(result)
}

fn apply_extracts(extracts: &[Extract], result: &mut RunResult) {
  let body: Option<Value> = result.response.json();
  for x in extracts.iter().filter(|x| x.enabled && !x.var.trim().is_empty() && !x.path.trim().is_empty()) {
    let path = x.path.trim();
    let value = if let Some(h) = path.strip_prefix("header:") {
      result.response.header(h.trim()).map(String::from)
    } else if path == "status" {
      Some(result.response.status.to_string())
    } else {
      body.as_ref().and_then(|b| vars::json_path(b, path)).map(vars::as_var)
    };
    match value {
      Some(v) => result.extracted.push(KeyValue::new(x.var.trim(), &v)),
      None => result.extract_errors.push(format!("{}: nothing at \"{}\"", x.var.trim(), path)),
    }
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionRun {
  pub collection: String,
  pub env_name: String,
  pub results: Vec<RunResult>,
  pub passed: usize,
  pub failed: usize,
  /// Requests not run because an earlier one failed.
  pub skipped: Vec<String>,
}

/// Runs a collection's requests in order. Each request sees the values the
/// earlier ones extracted. With `stop_on_error`, the first failure ends the run.
/// `only` limits the run to those request ids (kept in collection order).
pub async fn run_collection(
  wc: &Wc,
  env: &WcEnvironment,
  collection_id: &str,
  only: Option<&[String]>,
  stop_on_error: bool,
  source: &str,
  mut on_step: impl FnMut(&RunResult),
) -> Result<CollectionRun> {
  let c = store::get_collection(&wc.pool, collection_id).await?;
  let mut runtime = Vars::new();
  let mut out = CollectionRun { collection: c.name.clone(), env_name: env.name.clone(), results: vec![], passed: 0, failed: 0, skipped: vec![] };
  let todo: Vec<&WcRequest> = c.requests.iter().filter(|r| only.is_none_or(|ids| ids.contains(&r.id))).collect();
  for (i, r) in todo.iter().enumerate() {
    let spec = RequestSpec::from(*r);
    let res = execute(wc, env, &spec, &RunOptions { source, runtime: Some(&runtime), persist_extracts: true }).await?;
    for kv in &res.extracted {
      runtime.insert(kv.key.clone(), kv.value.clone());
    }
    let ok = res.ok();
    if ok {
      out.passed += 1;
    } else {
      out.failed += 1;
    }
    on_step(&res);
    out.results.push(res);
    if !ok && stop_on_error {
      out.skipped = todo[i + 1..].iter().map(|r| r.name.clone()).collect();
      break;
    }
  }
  Ok(out)
}

/// Whether a request changes data (for confirmations).
pub fn writes(spec: &RequestSpec) -> bool {
  is_write(&spec.method)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn builds_urls_with_path_and_query_params() {
    let mut v = Vars::new();
    v.insert("odata".into(), "https://h/Windchill/servlet/odata".into());
    v.insert("num".into(), "0001".into());
    let mut id = KeyValue::new("PartId", "OR:wt.part.WTPart:1");
    id.r#in = "path".into();
    let spec = RequestSpec {
      url: "{{odata}}/v5/ProdMgmt/Parts('{PartId}')".into(),
      query: vec![id, KeyValue::new("$select", "Number,Name"), KeyValue::new("$filter", "Number eq '{{num}}'"), KeyValue { enabled: false, ..KeyValue::new("$top", "1") }],
      ..Default::default()
    };
    assert_eq!(
      build_url(&spec, &v).unwrap(),
      "https://h/Windchill/servlet/odata/v5/ProdMgmt/Parts('OR:wt.part.WTPart:1')?$select=Number,Name&$filter=Number%20eq%20'0001'"
    );
    let mut empty = KeyValue::new("PartId", "");
    empty.r#in = "path".into();
    let spec = RequestSpec { url: "/x('{PartId}')".into(), query: vec![empty], ..Default::default() };
    assert!(build_url(&spec, &v).unwrap_err().to_string().contains("PartId"));
  }

  #[test]
  fn extracts_from_body_headers_and_status() {
    let mut r = RunResult::default();
    r.response.status = 200;
    r.response.body = r#"{"value":[{"ID":"OR:1"}]}"#.into();
    r.response.headers = vec![KeyValue::new("ETag", "W/\"1\"")];
    let x = |var: &str, path: &str| Extract { var: var.into(), path: path.into(), enabled: true };
    apply_extracts(&[x("id", "value[0].ID"), x("etag", "header:etag"), x("code", "status"), x("nope", "value[5].ID")], &mut r);
    let got: Vec<_> = r.extracted.iter().map(|k| format!("{}={}", k.key, k.value)).collect();
    assert_eq!(got, ["id=OR:1", "etag=W/\"1\"", "code=200"]);
    assert_eq!(r.extract_errors.len(), 1);
  }
}

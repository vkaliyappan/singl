//! What Windchill REST Services offers, read from Windchill itself:
//!
//! - domains: `GET /servlet/odata/` lists every domain with the path of its
//!   latest version (`…/servlet/odata/v5/ProdMgmt`);
//! - services: `GET /netmarkets/html/wrs/odata-to-swagger.jsp?v=<n>&d=<domain>`
//!   is the OpenAPI 3 document the WRS doc page renders (several MB). It is
//!   cached on disk per environment, domain and version until refreshed.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::client::{NONCE_HEADER, WcClient};
use super::{Wc, ensure_dir, file_stem, odata_root};
use crate::{CoreError, Result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Domain {
  /// e.g. "ProdMgmt"
  pub id: String,
  pub name: String,
  pub description: String,
  /// Latest version number, e.g. 5.
  pub latest_version: u32,
  /// `…/servlet/odata/v5/ProdMgmt`
  pub path: String,
}

/// One operation, as the catalog tree shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceSummary {
  pub method: String,
  /// Path under the domain root, as in the spec: `/Parts('{PartId}')`.
  pub path: String,
  pub summary: String,
  pub operation_id: String,
  /// "entity" (entity sets and their items), "navigation" (deeper paths),
  /// "action", "function", or "unclassified" (fits none of these).
  pub kind: String,
  /// Folder in the tree: the entity set, "Actions" / "Functions", or "Unclassified".
  pub group: String,
  pub deprecated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainServices {
  pub domain: String,
  pub version: String,
  pub title: String,
  pub description: String,
  /// Absolute URL of the domain root.
  pub server_url: String,
  pub services: Vec<ServiceSummary>,
  /// Seconds since the docs were read from Windchill, when served from the cache.
  pub cache_age_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Param {
  pub name: String,
  /// "path", "query" or "header".
  pub r#in: String,
  pub required: bool,
  pub r#type: String,
  pub description: String,
  pub default: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDetail {
  pub domain: String,
  pub version: String,
  pub method: String,
  pub path: String,
  pub summary: String,
  pub description: String,
  pub operation_id: String,
  /// URL to put in a request: `{{odata}}/v5/ProdMgmt/Parts('{PartId}')`.
  pub url_template: String,
  /// Without `CSRF_NONCE` (sent automatically).
  pub parameters: Vec<Param>,
  pub requires_csrf: bool,
  pub body_required: bool,
  /// Request body schema with `$ref`s inlined (a few levels deep).
  pub body_schema: Option<Value>,
  /// A body to start from, built from the schema.
  pub body_example: Option<String>,
  pub response_schema: Option<Value>,
}

// ---- domains ------------------------------------------------------------------

pub async fn domains(client: &WcClient) -> Result<Vec<Domain>> {
  let v = client.get_json(&format!("{}/", odata_root(client.base()))).await?;
  let items = match &v {
    Value::Array(a) => a.clone(),
    Value::Object(o) => o.get("value").and_then(Value::as_array).cloned().unwrap_or_default(),
    _ => vec![],
  };
  let mut out: Vec<Domain> = items
    .iter()
    .filter_map(|d| {
      let path = d.get("path")?.as_str()?.to_string();
      let id = d.get("id").and_then(Value::as_str).map(String::from).unwrap_or_else(|| path.rsplit('/').next().unwrap_or_default().to_string());
      let latest_version = path
        .split('/')
        .rev()
        .nth(1)
        .and_then(|s| s.strip_prefix('v'))
        .and_then(|n| n.parse().ok())
        .unwrap_or(1);
      Some(Domain {
        id,
        name: d.get("name").and_then(Value::as_str).unwrap_or_default().to_string(),
        description: d.get("description").and_then(Value::as_str).unwrap_or_default().to_string(),
        latest_version,
        path,
      })
    })
    .collect();
  out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
  Ok(out)
}

// ---- spec cache -----------------------------------------------------------------

pub fn cache_dir(wc: &Wc, env_id: &str) -> PathBuf {
  wc.root().join("catalog").join(file_stem(env_id))
}

fn spec_file(wc: &Wc, env_id: &str, domain: &str, version: &str) -> PathBuf {
  cache_dir(wc, env_id).join(format!("{}-{}.json", file_stem(domain), file_stem(version)))
}

/// `"5"`, `"v5"` → `"v5"`; empty → `None`.
pub fn norm_version(v: &str) -> Option<String> {
  let v = v.trim().trim_start_matches(['v', 'V']);
  v.parse::<u32>().ok().map(|n| format!("v{n}"))
}

/// Seconds since the cached spec was saved, if there is one.
pub fn cache_age(wc: &Wc, env_id: &str, domain: &str, version: &str) -> Option<u64> {
  let version = norm_version(version)?;
  let file = spec_file(wc, env_id, domain, &version);
  std::fs::metadata(file).ok()?.modified().ok()?.elapsed().ok().map(|d| d.as_secs())
}

/// How old a cached spec may be before it is fetched again.
#[derive(Debug, Clone, Copy)]
pub enum Freshness {
  /// Any cached copy will do (instant; the UI refreshes in the background).
  Cached,
  /// Fetch again when the copy is older than this many seconds.
  MaxAge(u64),
  /// Always fetch from Windchill.
  Live,
}

/// The domain's OpenAPI document, from the cache when `fresh` allows.
pub async fn spec(wc: &Wc, client: &WcClient, domain: &str, version: &str, fresh: Freshness) -> Result<Value> {
  let version = norm_version(version).ok_or_else(|| CoreError::Invalid(format!("Bad API version \"{version}\".")))?;
  let file = spec_file(wc, &client.env.id, domain, &version);
  let age = std::fs::metadata(&file).ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).map(|d| d.as_secs());
  let usable = match (fresh, age) {
    (_, None) | (Freshness::Live, _) => false,
    (Freshness::Cached, Some(_)) => true,
    (Freshness::MaxAge(max), Some(a)) => a <= max,
  };
  if usable {
    if let Some(v) = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
      return Ok(v);
    }
  }
  let url = format!(
    "{}/netmarkets/html/wrs/odata-to-swagger.jsp?v={}&d={}",
    client.base(),
    &version[1..],
    encode(domain)
  );
  let resp = client.send("GET", &url, &[], None).await?;
  if resp.session_expired {
    return Err(super::client::expired(&client.env.name));
  }
  let v: Value = resp
    .json()
    .filter(|v| v.get("paths").is_some())
    .ok_or_else(|| CoreError::NotFound(format!("Windchill has no {domain} {version} documentation (HTTP {}).", resp.status)))?;
  ensure_dir(&cache_dir(wc, &client.env.id))?;
  std::fs::write(&file, resp.body.as_bytes())?;
  Ok(v)
}

/// The domain's OData `$metadata` (EDMX XML), cached on disk next to its spec.
/// The UI parses it for the metadata browser and `$select`/`$expand` completion.
pub async fn metadata(wc: &Wc, client: &WcClient, domain: &str, version: &str, fresh: Freshness) -> Result<String> {
  let version = norm_version(version).ok_or_else(|| CoreError::Invalid(format!("Bad API version \"{version}\".")))?;
  let file = cache_dir(wc, &client.env.id).join(format!("{}-{}.edmx.xml", file_stem(domain), file_stem(&version)));
  let cached = !matches!(fresh, Freshness::Live)
    && std::fs::metadata(&file)
      .ok()
      .and_then(|m| m.modified().ok())
      .and_then(|t| t.elapsed().ok())
      .is_some_and(|age| !matches!(fresh, Freshness::MaxAge(max) if age.as_secs() > max));
  if cached {
    if let Ok(xml) = std::fs::read_to_string(&file) {
      return Ok(xml);
    }
  }
  let url = format!("{}/{}/{}/$metadata", odata_root(client.base()), version, domain);
  let accept = [super::KeyValue { key: "Accept".into(), value: "application/xml".into(), enabled: true, ..Default::default() }];
  let resp = client.send("GET", &url, &accept, None).await?;
  if resp.session_expired {
    return Err(super::client::expired(&client.env.name));
  }
  if resp.status >= 400 || !resp.body.contains("<edmx:Edmx") {
    return Err(CoreError::NotFound(format!(
      "Windchill has no {domain} {version} metadata (HTTP {}): {}",
      resp.status,
      super::client::snippet(&resp.body)
    )));
  }
  ensure_dir(&cache_dir(wc, &client.env.id))?;
  std::fs::write(&file, resp.body.as_bytes())?;
  Ok(resp.body)
}

/// Drops cached specs for an environment (all, or one domain).
pub fn clear_cache(wc: &Wc, env_id: &str, domain: Option<&str>) {
  match domain {
    None => {
      let _ = std::fs::remove_dir_all(cache_dir(wc, env_id));
    }
    Some(d) => {
      let prefix = format!("{}-", file_stem(d));
      if let Ok(rd) = std::fs::read_dir(cache_dir(wc, env_id)) {
        for e in rd.flatten() {
          if e.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = std::fs::remove_file(e.path());
          }
        }
      }
    }
  }
}

fn encode(s: &str) -> String {
  s.bytes()
    .map(|b| match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
      _ => format!("%{b:02X}"),
    })
    .collect()
}

// ---- services ---------------------------------------------------------------------

const METHODS: [&str; 6] = ["get", "post", "put", "patch", "delete", "head"];

/// Every operation in a spec, grouped for the tree.
pub fn services(domain: &str, version: &str, spec: &Value) -> DomainServices {
  let mut services = Vec::new();
  if let Some(paths) = spec.get("paths").and_then(Value::as_object) {
    for (path, ops) in paths {
      if path.is_empty() {
        continue;
      }
      let Some(ops) = ops.as_object() else { continue };
      for m in METHODS {
        let Some(op) = ops.get(m) else { continue };
        let operation_id = str_of(op, "operationId");
        let (kind, group) = classify(path, &operation_id);
        services.push(ServiceSummary {
          method: m.to_uppercase(),
          path: path.clone(),
          summary: str_of(op, "summary"),
          operation_id,
          kind,
          group,
          deprecated: op.get("deprecated").and_then(Value::as_bool).unwrap_or(false),
        });
      }
    }
  }
  let order = |s: &ServiceSummary| match s.method.as_str() {
    "GET" => 0,
    "POST" => 1,
    "PUT" => 2,
    "PATCH" => 3,
    "DELETE" => 4,
    _ => 5,
  };
  // Unclassified last, the rest by folder name
  services.sort_by(|a, b| (a.group == UNCLASSIFIED).cmp(&(b.group == UNCLASSIFIED)).then(a.group.cmp(&b.group)).then(a.path.len().cmp(&b.path.len())).then(a.path.cmp(&b.path)).then(order(a).cmp(&order(b))));
  DomainServices {
    domain: domain.to_string(),
    version: version.to_string(),
    title: spec.pointer("/info/title").and_then(Value::as_str).unwrap_or(domain).to_string(),
    description: strip_html(spec.pointer("/info/description").and_then(Value::as_str).unwrap_or_default()),
    server_url: server_url(spec),
    services,
    cache_age_secs: None,
  }
}

fn server_url(spec: &Value) -> String {
  spec.pointer("/servers/0/url").and_then(Value::as_str).unwrap_or_default().trim_end_matches('/').to_string()
}

/// (kind, group) from the path and the operation id Windchill generates:
/// unbound `_CheckInParts_Action_CheckInParts`, `_GetCSRFToken__Function_GetCSRFToken`;
/// bound `_Parts_PartId_PTC.ProdMgmt.CheckIn_PTC.ProdMgmt.Part.Action_CheckIn_With…`.
/// A bound operation's last segment is namespace-qualified (`PTC.ProdMgmt.CheckIn`).
fn classify(path: &str, operation_id: &str) -> (String, String) {
  let segments: Vec<&str> = path.trim_start_matches('/').split('/').filter(|s| !s.is_empty()).collect();
  let Some(&first) = segments.first() else { return unclassified() };
  let set = first.split('(').next().unwrap_or(first).to_string();
  let last = segments[segments.len() - 1];
  let qualified = segments.len() > 1 && last.split('(').next().unwrap_or(last).contains('.');
  let op_kind = if operation_id.contains("_Action_") || operation_id.contains(".Action_") {
    Some("action")
  } else if operation_id.contains("_Function_") || operation_id.contains(".Function_") {
    Some("function")
  } else if qualified {
    Some(if last.contains('(') { "function" } else { "action" })
  } else {
    None
  };
  match (op_kind, segments.len()) {
    // Unbound: their own folders.
    (Some("action"), 1) => ("action".into(), "Actions".into()),
    (Some(k), 1) => (k.into(), "Functions".into()),
    // Bound to an entity set or item: with that set.
    (Some(k), _) if is_name(&set) => (k.into(), set),
    (None, 1) if is_name(&set) => ("entity".into(), set),
    // Deeper: navigation properties, keys, and $count / $ref / $value.
    (None, _) if is_name(&set) && segments[1..].iter().all(|s| is_name(s.split('(').next().unwrap_or(s)) || is_system(s)) => {
      ("navigation".into(), set)
    }
    _ => unclassified(),
  }
}

const UNCLASSIFIED: &str = "Unclassified";

fn unclassified() -> (String, String) {
  ("unclassified".into(), UNCLASSIFIED.into())
}

/// A plain OData identifier (entity set, navigation property).
fn is_name(s: &str) -> bool {
  let mut c = s.chars();
  c.next().is_some_and(|f| f.is_ascii_alphabetic() || f == '_') && c.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn is_system(s: &str) -> bool {
  matches!(s, "$count" | "$ref" | "$value")
}

fn str_of(v: &Value, key: &str) -> String {
  v.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn strip_html(s: &str) -> String {
  let mut out = String::with_capacity(s.len());
  let mut in_tag = false;
  for c in s.chars() {
    match c {
      '<' => in_tag = true,
      '>' => {
        in_tag = false;
        out.push(' ');
      }
      _ if !in_tag => out.push(c),
      _ => {}
    }
  }
  out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Full detail of one operation.
pub fn describe(domain: &str, version: &str, spec: &Value, method: &str, path: &str) -> Result<ServiceDetail> {
  let m = method.trim().to_lowercase();
  let op = spec
    .get("paths")
    .and_then(|p| p.get(path))
    .and_then(|p| p.get(&m))
    .ok_or_else(|| CoreError::NotFound(format!("No {} {path} in {domain} {version}.", m.to_uppercase())))?;
  let mut requires_csrf = false;
  let mut parameters = Vec::new();
  let path_level = spec.get("paths").and_then(|p| p.get(path)).and_then(|p| p.get("parameters")).and_then(Value::as_array).cloned().unwrap_or_default();
  for p in path_level.iter().chain(op.get("parameters").and_then(Value::as_array).map(|a| a.as_slice()).unwrap_or_default()) {
    let p = resolve(spec, p, 0);
    let name = str_of(&p, "name");
    if name.eq_ignore_ascii_case(NONCE_HEADER) {
      requires_csrf = true;
      continue;
    }
    if parameters.iter().any(|x: &Param| x.name == name) {
      continue;
    }
    parameters.push(Param {
      r#in: str_of(&p, "in"),
      required: p.get("required").and_then(Value::as_bool).unwrap_or(false),
      r#type: p.pointer("/schema/type").and_then(Value::as_str).unwrap_or("string").to_string(),
      description: strip_html(&str_of(&p, "description")),
      default: p.pointer("/schema/default").cloned(),
      name,
    });
  }
  let body = op.pointer("/requestBody/content/application~1json/schema").map(|s| resolve(spec, s, 0));
  let body_required = op.pointer("/requestBody/required").and_then(Value::as_bool).unwrap_or(body.is_some());
  let body_example = body.as_ref().map(|s| serde_json::to_string_pretty(&example(s, 0)).unwrap_or_default());
  let response_schema = op
    .pointer("/responses/200/content/application~1json/schema")
    .or_else(|| op.pointer("/responses/201/content/application~1json/schema"))
    .map(|s| resolve(spec, s, 1));

  let server = server_url(spec);
  let url_template = match server.find("/servlet/odata/") {
    Some(i) => format!("{{{{odata}}}}/{}{}", &server[i + "/servlet/odata/".len()..], path),
    None => format!("{server}{path}"),
  };
  Ok(ServiceDetail {
    domain: domain.to_string(),
    version: version.to_string(),
    method: m.to_uppercase(),
    path: path.to_string(),
    summary: str_of(op, "summary"),
    description: strip_html(&str_of(op, "description")),
    operation_id: str_of(op, "operationId"),
    url_template,
    parameters,
    requires_csrf: requires_csrf || super::client::is_write(&m),
    body_required,
    body_schema: body,
    body_example,
    response_schema,
  })
}

/// Deepest `$ref` level inlined; deeper ones stay as `{ "$ref": … }`.
const MAX_DEPTH: usize = 4;

/// Inlines `$ref`s (`#/components/...`) up to [`MAX_DEPTH`] levels.
fn resolve(spec: &Value, v: &Value, depth: usize) -> Value {
  match v {
    Value::Object(o) => {
      if let Some(r) = o.get("$ref").and_then(Value::as_str) {
        if depth >= MAX_DEPTH {
          return v.clone();
        }
        let target = r.strip_prefix('#').and_then(|p| spec.pointer(p));
        return match target {
          Some(t) => {
            let mut out = resolve(spec, t, depth + 1);
            if let Value::Object(m) = &mut out {
              m.entry("x-ref").or_insert_with(|| Value::String(r.rsplit('/').next().unwrap_or(r).to_string()));
            }
            out
          }
          None => v.clone(),
        };
      }
      let mut out = Map::new();
      for (k, val) in o {
        out.insert(k.clone(), resolve(spec, val, depth));
      }
      Value::Object(out)
    }
    Value::Array(a) => Value::Array(a.iter().map(|x| resolve(spec, x, depth)).collect()),
    other => other.clone(),
  }
}

/// A sample value for a (resolved) schema.
pub fn example(schema: &Value, depth: usize) -> Value {
  if depth > 6 {
    return Value::Null;
  }
  if let Some(e) = schema.get("example") {
    if !(e.is_string() && e.as_str() == Some("") && schema.get("type").and_then(Value::as_str) != Some("string")) {
      return e.clone();
    }
  }
  if let Some(d) = schema.get("default") {
    return d.clone();
  }
  if let Some(first) = schema.get("enum").and_then(Value::as_array).and_then(|a| a.first()) {
    return first.clone();
  }
  for key in ["allOf", "anyOf", "oneOf"] {
    if let Some(list) = schema.get(key).and_then(Value::as_array) {
      let mut merged = Map::new();
      for s in list {
        if let Value::Object(o) = example(s, depth + 1) {
          merged.extend(o);
        } else if key != "allOf" {
          return example(s, depth + 1);
        }
      }
      return Value::Object(merged);
    }
  }
  if schema.get("$ref").is_some() {
    return json!({});
  }
  let ty = schema.get("type").and_then(Value::as_str).unwrap_or(if schema.get("properties").is_some() { "object" } else { "" });
  match ty {
    "object" => {
      let mut out = Map::new();
      if let Some(props) = schema.get("properties").and_then(Value::as_object) {
        for (k, p) in props {
          if p.get("readOnly").and_then(Value::as_bool) == Some(true) {
            continue;
          }
          out.insert(k.clone(), example(p, depth + 1));
        }
      }
      Value::Object(out)
    }
    "array" => Value::Array(schema.get("items").map(|i| vec![example(i, depth + 1)]).unwrap_or_default()),
    "integer" | "number" => json!(0),
    "boolean" => json!(false),
    "string" => match schema.get("format").and_then(Value::as_str) {
      Some("date-time") => json!("2026-01-01T00:00:00Z"),
      Some("date") => json!("2026-01-01"),
      _ => json!(""),
    },
    _ => Value::Null,
  }
}

/// Tree data for one domain: groups (folders) to their services.
pub fn grouped(list: &DomainServices) -> BTreeMap<String, Vec<&ServiceSummary>> {
  let mut out: BTreeMap<String, Vec<&ServiceSummary>> = BTreeMap::new();
  for s in &list.services {
    out.entry(s.group.clone()).or_default().push(s);
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  fn spec() -> Value {
    json!({
      "openapi": "3.0.1",
      "info": { "title": "PTC.ProdMgmt", "description": "PTC Product Management Domain<br><font color='red'>Deprecated</font>", "version": "5" },
      "servers": [{ "url": "https://wc.example.com/Windchill/servlet/odata/v5/ProdMgmt" }],
      "paths": {
        "": {},
        "/CheckInParts": { "post": {
          "summary": "Execute CheckInParts", "operationId": "_CheckInParts_Action_CheckInParts",
          "parameters": [{ "name": "CSRF_NONCE", "in": "header", "required": true, "schema": { "type": "string" } }],
          "requestBody": { "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Body" } } }, "required": true }
        }},
        "/Parts": { "get": { "summary": "Get Parts", "operationId": "_Parts_GetParts", "parameters": [{ "name": "$top", "in": "query", "schema": { "type": "integer" } }] } },
        "/Parts('{PartId}')": {
          "get": { "summary": "Get a Part", "operationId": "_Parts_PartId__GetPart", "parameters": [{ "name": "PartId", "in": "path", "required": true, "schema": { "type": "string" } }] },
          "patch": { "summary": "Update", "operationId": "_Parts_PartId__UpdatePart" }
        },
        "/Parts('{PartId}')/Uses": { "get": { "summary": "Uses", "operationId": "_Parts_PartId__Uses" } },
        "/GetCSRFToken()": { "get": { "summary": "Token", "operationId": "_GetCSRFToken__Function_GetCSRFToken" } }
      },
      "components": { "schemas": {
        "Body": { "type": "object", "properties": {
          "Workables": { "type": "array", "items": { "$ref": "#/components/schemas/PTC.ID" } },
          "CheckInNote": { "type": "string", "example": "" }
        }},
        "PTC.ID": { "type": "object", "properties": { "ID": { "type": "string" } } }
      }}
    })
  }

  #[test]
  fn lists_and_groups_services() {
    let list = services("ProdMgmt", "v5", &spec());
    assert_eq!(list.title, "PTC.ProdMgmt");
    assert_eq!(list.description, "PTC Product Management Domain Deprecated");
    let g = grouped(&list);
    assert_eq!(g.keys().collect::<Vec<_>>(), ["Actions", "Functions", "Parts"]);
    let parts: Vec<_> = g["Parts"].iter().map(|s| format!("{} {} {}", s.method, s.path, s.kind)).collect();
    assert_eq!(parts, ["GET /Parts entity", "GET /Parts('{PartId}') entity", "PATCH /Parts('{PartId}') entity", "GET /Parts('{PartId}')/Uses navigation"]);
  }

  #[test]
  fn bound_operations_are_not_navigation() {
    let (k, g) = classify(
      "/Parts('{PartId}')/PTC.ProdMgmt.CheckIn",
      "_Parts_PartId_PTC.ProdMgmt.CheckIn_PTC.ProdMgmt.Part.Action_CheckIn_With_CheckOutNote",
    );
    assert_eq!((k.as_str(), g.as_str()), ("action", "Parts"));
    let (k, g) = classify(
      "/Parts('{PartId}')/PTC.ProdMgmt.GetAssignedExpression()",
      "_Parts_PartId_PTC.ProdMgmt.GetAssignedExpression__PTC.ProdMgmt.Part.Function_GetAssignedExpression",
    );
    assert_eq!((k.as_str(), g.as_str()), ("function", "Parts"));
    assert_eq!(classify("/Parts('{PartId}')/Uses", "_Parts_PartId_Uses").0, "navigation");
    assert_eq!(classify("/Parts/$count", "").0, "navigation");
  }

  #[test]
  fn unknown_shapes_are_unclassified() {
    for path in ["/", "/$batch", "/Parts('{PartId}')/Uses-x", "/1Parts"] {
      assert_eq!(classify(path, ""), ("unclassified".to_string(), "Unclassified".to_string()), "{path}");
    }
  }

  #[test]
  fn describes_with_template_and_body_example() {
    let d = describe("ProdMgmt", "v5", &spec(), "POST", "/CheckInParts").unwrap();
    assert_eq!(d.url_template, "{{odata}}/v5/ProdMgmt/CheckInParts");
    assert!(d.requires_csrf);
    assert!(d.parameters.is_empty());
    let ex: Value = serde_json::from_str(d.body_example.as_deref().unwrap()).unwrap();
    assert_eq!(ex, json!({ "Workables": [{ "ID": "" }], "CheckInNote": "" }));
    let g = describe("ProdMgmt", "v5", &spec(), "get", "/Parts('{PartId}')").unwrap();
    assert_eq!(g.parameters[0].r#in, "path");
    assert!(!g.requires_csrf);
    assert_eq!(norm_version("5").as_deref(), Some("v5"));
    assert_eq!(norm_version("V6").as_deref(), Some("v6"));
    assert!(norm_version("").is_none());
  }
}

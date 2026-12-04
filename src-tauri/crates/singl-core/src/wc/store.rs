//! Windchill environments, saved requests (in collections) and call history.
//! List-valued columns hold JSON text; rows come back with them parsed.

use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

use super::{Extract, KeyValue, normalize_base};
use crate::db::now;
use crate::{CoreError, Result};

/// History keeps this many calls; older ones are dropped.
const HISTORY_KEEP: i64 = 1000;
/// Longest response body kept in history (the caller still gets the whole of it).
pub const HISTORY_BODY_MAX: usize = 1024 * 1024;

fn new_id() -> String {
  uuid::Uuid::new_v4().to_string()
}

fn parse_list<T: for<'de> Deserialize<'de>>(text: &str) -> Vec<T> {
  serde_json::from_str(text).unwrap_or_default()
}

fn to_json<T: Serialize>(v: &T) -> String {
  serde_json::to_string(v).unwrap_or_else(|_| "[]".into())
}

fn invalid(msg: impl Into<String>) -> CoreError {
  CoreError::Invalid(msg.into())
}

// ---- environments -------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WcEnvironment {
  #[serde(default)]
  pub id: String,
  pub name: String,
  /// `https://host/Windchill`
  pub base_url: String,
  /// Default OData version for new requests, e.g. "v5"; empty = each domain's latest.
  #[serde(default)]
  pub api_version: String,
  /// Production-like: the UI asks before write calls, the MCP server refuses them without `confirm`.
  #[serde(default)]
  pub protected: bool,
  #[serde(default = "super::yes")]
  pub enabled: bool,
  #[serde(default)]
  pub variables: Vec<KeyValue>,
  #[serde(default)]
  pub position: i64,
  #[serde(default)]
  pub created_at: i64,
  #[serde(default)]
  pub updated_at: i64,
}

#[derive(FromRow)]
#[sqlx(rename_all = "camelCase")]
struct EnvRow {
  id: String,
  name: String,
  base_url: String,
  api_version: String,
  protected: bool,
  enabled: bool,
  variables: String,
  position: i64,
  created_at: i64,
  updated_at: i64,
}

impl From<EnvRow> for WcEnvironment {
  fn from(r: EnvRow) -> Self {
    Self {
      id: r.id,
      name: r.name,
      base_url: r.base_url,
      api_version: r.api_version,
      protected: r.protected,
      enabled: r.enabled,
      variables: parse_list(&r.variables),
      position: r.position,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }
  }
}

pub async fn list_environments(pool: &SqlitePool) -> Result<Vec<WcEnvironment>> {
  let rows: Vec<EnvRow> = sqlx::query_as("SELECT * FROM wc_environments ORDER BY position, name").fetch_all(pool).await?;
  Ok(rows.into_iter().map(Into::into).collect())
}

/// By id or (case-insensitive) name.
pub async fn get_environment(pool: &SqlitePool, id_or_name: &str) -> Result<WcEnvironment> {
  let row: Option<EnvRow> = sqlx::query_as("SELECT * FROM wc_environments WHERE id = ?1 OR lower(name) = lower(?1)")
    .bind(id_or_name.trim())
    .fetch_optional(pool)
    .await?;
  row.map(Into::into).ok_or_else(|| {
    CoreError::NotFound(format!("No Windchill environment \"{id_or_name}\". Add one under Settings → Windchill Environments."))
  })
}

/// Creates (empty id) or updates an environment; returns it as stored.
pub async fn save_environment(pool: &SqlitePool, env: &WcEnvironment) -> Result<WcEnvironment> {
  let name = env.name.trim();
  if name.is_empty() {
    return Err(invalid("Name is required."));
  }
  let base = normalize_base(&env.base_url);
  if !(base.starts_with("https://") || base.starts_with("http://")) {
    return Err(invalid("Base URL must start with https:// (e.g. https://host/Windchill)."));
  }
  let version = env.api_version.trim().to_lowercase();
  if !version.is_empty() && !(version.starts_with('v') && version[1..].parse::<u32>().is_ok()) {
    return Err(invalid("API version must look like v5, or be empty for each domain's latest."));
  }
  let vars = to_json(&env.variables.iter().filter(|v| !v.key.trim().is_empty()).collect::<Vec<_>>());
  let ts = now();
  let id = if env.id.trim().is_empty() { new_id() } else { env.id.clone() };
  sqlx::query(
    "INSERT INTO wc_environments (id, name, baseUrl, apiVersion, protected, enabled, variables, position, createdAt, updatedAt)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, baseUrl = excluded.baseUrl, apiVersion = excluded.apiVersion,
       protected = excluded.protected, enabled = excluded.enabled, variables = excluded.variables,
       position = excluded.position, updatedAt = excluded.updatedAt",
  )
  .bind(&id)
  .bind(name)
  .bind(&base)
  .bind(&version)
  .bind(env.protected)
  .bind(env.enabled)
  .bind(&vars)
  .bind(env.position)
  .bind(ts)
  .execute(pool)
  .await
  .map_err(|e| match &e {
    sqlx::Error::Database(d) if d.message().contains("UNIQUE") => invalid(format!("An environment named \"{name}\" already exists.")),
    _ => e.into(),
  })?;
  get_environment(pool, &id).await
}

pub async fn delete_environment(pool: &SqlitePool, id: &str) -> Result<()> {
  sqlx::query("DELETE FROM wc_environments WHERE id = ?").bind(id).execute(pool).await?;
  Ok(())
}

/// Sets (adds or replaces) variables on an environment, as extracts do.
pub async fn set_env_variables(pool: &SqlitePool, env_id: &str, values: &[KeyValue]) -> Result<()> {
  if values.is_empty() {
    return Ok(());
  }
  let mut env = get_environment(pool, env_id).await?;
  for v in values {
    match env.variables.iter_mut().find(|e| e.key == v.key) {
      Some(e) => {
        e.value = v.value.clone();
        e.enabled = true;
      }
      None => env.variables.push(KeyValue::new(&v.key, &v.value)),
    }
  }
  sqlx::query("UPDATE wc_environments SET variables = ?, updatedAt = ? WHERE id = ?")
    .bind(to_json(&env.variables))
    .bind(now())
    .bind(&env.id)
    .execute(pool)
    .await?;
  Ok(())
}

// ---- collections and saved requests ------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WcRequest {
  #[serde(default)]
  pub id: String,
  #[serde(default)]
  pub collection_id: String,
  pub name: String,
  #[serde(default = "get")]
  pub method: String,
  #[serde(default)]
  pub url: String,
  #[serde(default)]
  pub query: Vec<KeyValue>,
  #[serde(default)]
  pub headers: Vec<KeyValue>,
  #[serde(default)]
  pub body: String,
  #[serde(default)]
  pub extracts: Vec<Extract>,
  #[serde(default)]
  pub notes: String,
  #[serde(default)]
  pub position: i64,
  #[serde(default)]
  pub created_at: i64,
  #[serde(default)]
  pub updated_at: i64,
}

fn get() -> String {
  "GET".into()
}

#[derive(FromRow)]
#[sqlx(rename_all = "camelCase")]
struct RequestRow {
  id: String,
  collection_id: String,
  name: String,
  method: String,
  url: String,
  query: String,
  headers: String,
  body: String,
  extracts: String,
  notes: String,
  position: i64,
  created_at: i64,
  updated_at: i64,
}

impl From<RequestRow> for WcRequest {
  fn from(r: RequestRow) -> Self {
    Self {
      id: r.id,
      collection_id: r.collection_id,
      name: r.name,
      method: r.method,
      url: r.url,
      query: parse_list(&r.query),
      headers: parse_list(&r.headers),
      body: r.body,
      extracts: parse_list(&r.extracts),
      notes: r.notes,
      position: r.position,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WcCollection {
  #[serde(default)]
  pub id: String,
  pub name: String,
  #[serde(default)]
  pub description: String,
  #[serde(default)]
  pub variables: Vec<KeyValue>,
  #[serde(default)]
  pub position: i64,
  #[serde(default)]
  pub requests: Vec<WcRequest>,
  #[serde(default)]
  pub created_at: i64,
  #[serde(default)]
  pub updated_at: i64,
}

#[derive(FromRow)]
#[sqlx(rename_all = "camelCase")]
struct CollectionRow {
  id: String,
  name: String,
  description: String,
  variables: String,
  position: i64,
  created_at: i64,
  updated_at: i64,
}

/// Every collection with its requests, in order.
pub async fn list_collections(pool: &SqlitePool) -> Result<Vec<WcCollection>> {
  let cols: Vec<CollectionRow> = sqlx::query_as("SELECT * FROM wc_collections ORDER BY position, name").fetch_all(pool).await?;
  let reqs: Vec<RequestRow> = sqlx::query_as("SELECT * FROM wc_requests ORDER BY position, name").fetch_all(pool).await?;
  let mut reqs: Vec<WcRequest> = reqs.into_iter().map(Into::into).collect();
  Ok(
    cols
      .into_iter()
      .map(|c| {
        let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut reqs).into_iter().partition(|r| r.collection_id == c.id);
        reqs = rest;
        WcCollection {
          id: c.id,
          name: c.name,
          description: c.description,
          variables: parse_list(&c.variables),
          position: c.position,
          requests: mine,
          created_at: c.created_at,
          updated_at: c.updated_at,
        }
      })
      .collect(),
  )
}

/// By id or (case-insensitive) name.
pub async fn get_collection(pool: &SqlitePool, id_or_name: &str) -> Result<WcCollection> {
  let key = id_or_name.trim().to_lowercase();
  list_collections(pool)
    .await?
    .into_iter()
    .find(|c| c.id == id_or_name.trim() || c.name.to_lowercase() == key)
    .ok_or_else(|| CoreError::NotFound(format!("No collection \"{id_or_name}\".")))
}

/// Creates or updates a collection's own fields (not its requests).
pub async fn save_collection(pool: &SqlitePool, c: &WcCollection) -> Result<String> {
  let name = c.name.trim();
  if name.is_empty() {
    return Err(invalid("Collection name is required."));
  }
  let id = if c.id.trim().is_empty() { new_id() } else { c.id.clone() };
  let position = if c.id.trim().is_empty() {
    sqlx::query_scalar::<_, i64>("SELECT COALESCE(MAX(position) + 1, 0) FROM wc_collections").fetch_one(pool).await?
  } else {
    c.position
  };
  let ts = now();
  sqlx::query(
    "INSERT INTO wc_collections (id, name, description, variables, position, createdAt, updatedAt)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
       variables = excluded.variables, position = excluded.position, updatedAt = excluded.updatedAt",
  )
  .bind(&id)
  .bind(name)
  .bind(c.description.trim())
  .bind(to_json(&c.variables.iter().filter(|v| !v.key.trim().is_empty()).collect::<Vec<_>>()))
  .bind(position)
  .bind(ts)
  .execute(pool)
  .await?;
  Ok(id)
}

pub async fn delete_collection(pool: &SqlitePool, id: &str) -> Result<()> {
  sqlx::query("DELETE FROM wc_collections WHERE id = ?").bind(id).execute(pool).await?;
  Ok(())
}

/// Creates or updates a saved request; returns it as stored.
pub async fn save_request(pool: &SqlitePool, r: &WcRequest) -> Result<WcRequest> {
  let name = r.name.trim();
  if name.is_empty() {
    return Err(invalid("Request name is required."));
  }
  if r.collection_id.trim().is_empty() {
    return Err(invalid("Pick a collection to save the request in."));
  }
  let method = r.method.trim().to_uppercase();
  if !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].contains(&method.as_str()) {
    return Err(invalid(format!("Unsupported method \"{method}\".")));
  }
  let id = if r.id.trim().is_empty() { new_id() } else { r.id.clone() };
  let existing: Option<i64> = sqlx::query_scalar("SELECT position FROM wc_requests WHERE id = ?").bind(&id).fetch_optional(pool).await?;
  let position = match existing {
    Some(p) if r.position == 0 => p,
    Some(_) => r.position,
    None => {
      sqlx::query_scalar::<_, i64>("SELECT COALESCE(MAX(position) + 1, 0) FROM wc_requests WHERE collectionId = ?")
        .bind(&r.collection_id)
        .fetch_one(pool)
        .await?
    }
  };
  let ts = now();
  sqlx::query(
    "INSERT INTO wc_requests (id, collectionId, name, method, url, query, headers, body, extracts, notes, position, createdAt, updatedAt)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)
     ON CONFLICT(id) DO UPDATE SET collectionId = excluded.collectionId, name = excluded.name, method = excluded.method,
       url = excluded.url, query = excluded.query, headers = excluded.headers, body = excluded.body,
       extracts = excluded.extracts, notes = excluded.notes, position = excluded.position, updatedAt = excluded.updatedAt",
  )
  .bind(&id)
  .bind(&r.collection_id)
  .bind(name)
  .bind(&method)
  .bind(r.url.trim())
  .bind(to_json(&r.query))
  .bind(to_json(&r.headers))
  .bind(&r.body)
  .bind(to_json(&r.extracts))
  .bind(&r.notes)
  .bind(position)
  .bind(ts)
  .execute(pool)
  .await
  .map_err(|e| match &e {
    sqlx::Error::Database(d) if d.message().contains("FOREIGN KEY") => invalid("That collection no longer exists."),
    _ => e.into(),
  })?;
  get_request(pool, &id).await
}

pub async fn get_request(pool: &SqlitePool, id: &str) -> Result<WcRequest> {
  let row: Option<RequestRow> = sqlx::query_as("SELECT * FROM wc_requests WHERE id = ?").bind(id).fetch_optional(pool).await?;
  row.map(Into::into).ok_or_else(|| CoreError::NotFound(format!("No saved request \"{id}\".")))
}

/// A saved request by id, or by `Collection/Request name` (case-insensitive).
pub async fn find_request(pool: &SqlitePool, key: &str) -> Result<WcRequest> {
  if let Ok(r) = get_request(pool, key.trim()).await {
    return Ok(r);
  }
  let (col, name) = key.rsplit_once('/').ok_or_else(|| {
    CoreError::NotFound(format!("No saved request \"{key}\". Use its id or \"Collection/Request name\"."))
  })?;
  let c = get_collection(pool, col).await?;
  let name = name.trim().to_lowercase();
  c.requests
    .into_iter()
    .find(|r| r.name.to_lowercase() == name)
    .ok_or_else(|| CoreError::NotFound(format!("No request \"{}\" in collection \"{}\".", name, c.name)))
}

pub async fn delete_request(pool: &SqlitePool, id: &str) -> Result<()> {
  sqlx::query("DELETE FROM wc_requests WHERE id = ?").bind(id).execute(pool).await?;
  Ok(())
}

/// Puts a collection's requests in the given order.
pub async fn reorder_requests(pool: &SqlitePool, collection_id: &str, ids: &[String]) -> Result<()> {
  let mut tx = pool.begin().await?;
  for (i, id) in ids.iter().enumerate() {
    sqlx::query("UPDATE wc_requests SET position = ?, collectionId = ? WHERE id = ?")
      .bind(i as i64)
      .bind(collection_id)
      .bind(id)
      .execute(&mut *tx)
      .await?;
  }
  tx.commit().await?;
  Ok(())
}

const EXPORT_FORMAT: &str = "singl-wc-collection";

/// A collection with its requests as portable JSON (no ids or timestamps).
pub async fn export_collection(pool: &SqlitePool, id: &str) -> Result<String> {
  let c = get_collection(pool, id).await?;
  let requests: Vec<serde_json::Value> = c
    .requests
    .iter()
    .map(|r| {
      serde_json::json!({
        "name": r.name, "method": r.method, "url": r.url, "query": r.query, "headers": r.headers,
        "body": r.body, "extracts": r.extracts, "notes": r.notes,
      })
    })
    .collect();
  let doc = serde_json::json!({
    "format": EXPORT_FORMAT, "version": 1,
    "collection": { "name": c.name, "description": c.description, "variables": c.variables, "requests": requests },
  });
  Ok(serde_json::to_string_pretty(&doc).unwrap_or_default())
}

/// Adds a collection from [`export_collection`] JSON; returns its new id.
/// A name already in use gets " (imported)" appended.
pub async fn import_collection(pool: &SqlitePool, json: &str) -> Result<String> {
  let doc: serde_json::Value = serde_json::from_str(json).map_err(|e| invalid(format!("Not valid JSON: {e}")))?;
  if doc.get("format").and_then(|f| f.as_str()) != Some(EXPORT_FORMAT) {
    return Err(invalid("Not a singl Windchill collection export."));
  }
  let c = doc.get("collection").ok_or_else(|| invalid("The file has no collection."))?;
  let mut name = c.get("name").and_then(|v| v.as_str()).unwrap_or("Imported").trim().to_string();
  let existing = list_collections(pool).await?;
  while existing.iter().any(|e| e.name.eq_ignore_ascii_case(&name)) {
    name.push_str(" (imported)");
  }
  let id = save_collection(
    pool,
    &WcCollection {
      id: String::new(),
      name,
      description: c.get("description").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
      variables: serde_json::from_value(c.get("variables").cloned().unwrap_or_default()).unwrap_or_default(),
      position: 0,
      requests: vec![],
      created_at: 0,
      updated_at: 0,
    },
  )
  .await?;
  for r in c.get("requests").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
    let mut req: WcRequest = serde_json::from_value(r).map_err(|e| invalid(format!("Bad request in the file: {e}")))?;
    req.id = String::new();
    req.collection_id = id.clone();
    req.position = 0;
    save_request(pool, &req).await?;
  }
  Ok(id)
}

// ---- history -------------------------------------------------------------------

/// One recorded call. List views leave the bodies empty.
#[derive(Debug, Clone, Default, Serialize, Deserialize, FromRow)]
#[sqlx(rename_all = "camelCase")]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
  #[serde(default)]
  pub id: i64,
  pub env_id: String,
  pub env_name: String,
  pub request_id: String,
  pub request_name: String,
  /// "ui", "run" (collection run) or "mcp".
  pub source: String,
  pub method: String,
  pub url: String,
  /// JSON array of [`KeyValue`] (secrets masked).
  pub request_headers: String,
  pub request_body: String,
  pub status: i64,
  pub response_headers: String,
  pub response_body: String,
  pub duration_ms: i64,
  pub error: String,
  pub created_at: i64,
}

pub async fn add_history(pool: &SqlitePool, e: &HistoryEntry) -> Result<i64> {
  let mut body = e.response_body.clone();
  if body.len() > HISTORY_BODY_MAX {
    let mut cut = HISTORY_BODY_MAX;
    while !body.is_char_boundary(cut) {
      cut -= 1;
    }
    body.truncate(cut);
    body.push_str("\n…(truncated in history)");
  }
  let id = sqlx::query(
    "INSERT INTO wc_history (envId, envName, requestId, requestName, source, method, url, requestHeaders, requestBody,
       status, responseHeaders, responseBody, durationMs, error, createdAt)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
  )
  .bind(&e.env_id)
  .bind(&e.env_name)
  .bind(&e.request_id)
  .bind(&e.request_name)
  .bind(&e.source)
  .bind(&e.method)
  .bind(&e.url)
  .bind(&e.request_headers)
  .bind(&e.request_body)
  .bind(e.status)
  .bind(&e.response_headers)
  .bind(&body)
  .bind(e.duration_ms)
  .bind(&e.error)
  .bind(if e.created_at > 0 { e.created_at } else { now() })
  .execute(pool)
  .await?
  .last_insert_rowid();
  sqlx::query("DELETE FROM wc_history WHERE id <= (SELECT id FROM wc_history ORDER BY id DESC LIMIT 1 OFFSET ?)")
    .bind(HISTORY_KEEP)
    .execute(pool)
    .await?;
  Ok(id)
}

/// Newest first, without bodies. `search` matches the URL or request name.
pub async fn list_history(pool: &SqlitePool, limit: i64, env: Option<&str>, search: Option<&str>) -> Result<Vec<HistoryEntry>> {
  let like = search.map(|s| format!("%{}%", s.trim())).unwrap_or_else(|| "%".into());
  let env = env.unwrap_or("").trim().to_string();
  Ok(
    sqlx::query_as(
      "SELECT id, envId, envName, requestId, requestName, source, method, url, '' AS requestHeaders, '' AS requestBody,
         status, '' AS responseHeaders, '' AS responseBody, durationMs, error, createdAt
       FROM wc_history
       WHERE (?1 = '' OR envId = ?1 OR lower(envName) = lower(?1)) AND (url LIKE ?2 OR requestName LIKE ?2)
       ORDER BY id DESC LIMIT ?3",
    )
    .bind(env)
    .bind(like)
    .bind(limit.clamp(1, HISTORY_KEEP))
    .fetch_all(pool)
    .await?,
  )
}

pub async fn get_history(pool: &SqlitePool, id: i64) -> Result<HistoryEntry> {
  sqlx::query_as("SELECT * FROM wc_history WHERE id = ?")
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| CoreError::NotFound(format!("No history entry {id}.")))
}

pub async fn clear_history(pool: &SqlitePool) -> Result<()> {
  sqlx::query("DELETE FROM wc_history").execute(pool).await?;
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  async fn pool() -> (tempfile::TempDir, SqlitePool) {
    let dir = tempfile::tempdir().unwrap();
    let pool = crate::db::open(&dir.path().join("singl.db")).await.unwrap();
    (dir, pool)
  }

  #[tokio::test]
  async fn environments_round_trip_and_extract_vars() {
    let (_d, pool) = pool().await;
    let env = save_environment(
      &pool,
      &WcEnvironment {
        id: String::new(),
        name: "test".into(),
        base_url: "https://wc.example.com/Windchill/".into(),
        api_version: "V5".into(),
        protected: false,
        enabled: true,
        variables: vec![KeyValue::new("partNumber", "0001")],
        position: 0,
        created_at: 0,
        updated_at: 0,
      },
    )
    .await
    .unwrap();
    assert_eq!(env.base_url, "https://wc.example.com/Windchill");
    assert_eq!(env.api_version, "v5");
    set_env_variables(&pool, "TEST", &[KeyValue::new("partId", "OR:1"), KeyValue::new("partNumber", "0002")]).await.unwrap();
    let env = get_environment(&pool, &env.id).await.unwrap();
    let vars: Vec<_> = env.variables.iter().map(|v| (v.key.as_str(), v.value.as_str())).collect();
    assert_eq!(vars, [("partNumber", "0002"), ("partId", "OR:1")]);
  }

  #[tokio::test]
  async fn requests_live_in_collections_and_resolve_by_name() {
    let (_d, pool) = pool().await;
    let cid = save_collection(&pool, &WcCollection { id: String::new(), name: "Parts".into(), description: String::new(), variables: vec![], position: 0, requests: vec![], created_at: 0, updated_at: 0 }).await.unwrap();
    let r = WcRequest {
      id: String::new(),
      collection_id: cid.clone(),
      name: "Get part".into(),
      method: "get".into(),
      url: "{{odata}}/v5/ProdMgmt/Parts".into(),
      query: vec![],
      headers: vec![],
      body: String::new(),
      extracts: vec![Extract { var: "partId".into(), path: "value[0].ID".into(), enabled: true }],
      notes: String::new(),
      position: 0,
      created_at: 0,
      updated_at: 0,
    };
    let saved = save_request(&pool, &r).await.unwrap();
    assert_eq!(saved.method, "GET");
    assert_eq!(find_request(&pool, "parts/GET PART").await.unwrap().id, saved.id);
    let cols = list_collections(&pool).await.unwrap();
    assert_eq!(cols[0].requests.len(), 1);
    let json = export_collection(&pool, &cid).await.unwrap();
    let copy = import_collection(&pool, &json).await.unwrap();
    let copy = get_collection(&pool, &copy).await.unwrap();
    assert_eq!(copy.name, "Parts (imported)");
    assert_eq!(copy.requests[0].extracts[0].var, "partId");
    delete_collection(&pool, &cid).await.unwrap();
    assert!(get_request(&pool, &saved.id).await.is_err());
  }

  #[tokio::test]
  async fn history_is_listed_newest_first_without_bodies() {
    let (_d, pool) = pool().await;
    for i in 0..3 {
      add_history(&pool, &HistoryEntry { method: "GET".into(), url: format!("https://x/{i}"), response_body: "{}".into(), status: 200, ..Default::default() }).await.unwrap();
    }
    let list = list_history(&pool, 10, None, Some("x/1")).await.unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].response_body.is_empty());
    assert_eq!(get_history(&pool, list[0].id).await.unwrap().response_body, "{}");
  }
}

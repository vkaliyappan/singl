//! The Windchill tools, shared by the `wc-mcp` server (outside AI clients) and
//! the singl assistant. Calls that change data need `confirm: true`; the
//! assistant sets it after its own approval card.
//!
//! A call that needs a login fails with an error [`login_needed`] recognises,
//! so each caller can get the user signed in its own way (a card in the
//! assistant's chat, `wc_login` over MCP) and retry.

use serde_json::{Value, json};

use super::catalog;
use super::client::{WcClient, is_write};
use super::runner::{self, RequestSpec, RunOptions, RunResult};
use super::session;
use super::store::{self, WcCollection, WcEnvironment, WcRequest};
use super::{Extract, KeyValue, Wc};
use crate::{CoreError, Result};

/// Longest response body handed to the model; the rest is cut (history keeps more).
const MAX_BODY: usize = 60_000;
/// Service docs older than this are fetched again, so new Windchill services show up.
const SPEC_MAX_AGE: u64 = 300;

/// Whether an error means the user must (re)log in to Windchill.
/// Matches what [`session::load_state`] and [`super::client::expired`] say.
pub fn login_needed(message: &str) -> bool {
  message.contains("Not logged in to Windchill") || message.contains("Windchill session for") || message.contains("saved login for")
}

/// The environment named by `env`, or the only enabled one.
pub async fn env(wc: &Wc, args: &Value) -> Result<WcEnvironment> {
  match args.get("env").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
    Some(e) => store::get_environment(&wc.pool, e).await,
    None => {
      let envs: Vec<_> = store::list_environments(&wc.pool).await?.into_iter().filter(|e| e.enabled).collect();
      match envs.as_slice() {
        [one] => Ok(one.clone()),
        [] => Err(CoreError::NotFound("No Windchill environments. Add one in singl under Settings → Windchill Environments.".into())),
        many => Err(CoreError::Invalid(format!(
          "Pass env: one of {}.",
          many.iter().map(|e| format!("\"{}\"", e.name)).collect::<Vec<_>>().join(", ")
        ))),
      }
    }
  }
}

/// Runs tool `name` for `source` ("mcp" or "assistant").
pub async fn call(wc: &Wc, name: &str, args: &Value, source: &str) -> Result<String> {
  let s = |key: &str| args.get(key).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
  let need = |key: &str| s(key).ok_or_else(|| CoreError::Invalid(format!("Missing required argument \"{key}\".")));
  let confirmed = args.get("confirm").and_then(Value::as_bool).unwrap_or(false);

  match name {
    "wc_list_environments" => {
      let envs = store::list_environments(&wc.pool).await?;
      let out: Vec<Value> = envs
        .iter()
        .map(|e| {
          let st = session::status(wc, &e.id, "");
          json!({
            "name": e.name, "baseUrl": e.base_url, "apiVersion": e.api_version, "protected": e.protected,
            "enabled": e.enabled, "loggedIn": st.exists, "sessionValid": st.valid, "session": st.message,
            "variables": e.variables.iter().filter(|v| v.enabled).map(|v| v.key.clone()).collect::<Vec<_>>(),
          })
        })
        .collect();
      pretty(&out)
    }
    "wc_session_status" => {
      let env = env(wc, args).await?;
      pretty(&session::check(wc, &env.id).await?)
    }
    "wc_list_domains" => {
      let env = env(wc, args).await?;
      let c = WcClient::connect(wc, &env).await?;
      let out: Vec<String> = catalog::domains(&c)
        .await?
        .iter()
        .map(|d| format!("{} (v1–v{}): {}", d.id, d.latest_version, d.name))
        .collect();
      Ok(out.join("\n"))
    }
    "wc_list_services" => {
      let env = env(wc, args).await?;
      let c = WcClient::connect(wc, &env).await?;
      let domain = need("domain")?;
      let version = version(&c, &env, domain, s("version")).await?;
      let spec = catalog::spec(wc, &c, domain, &version, catalog::Freshness::MaxAge(SPEC_MAX_AGE)).await?;
      let list = catalog::services(domain, &version, &spec);
      let filter = s("filter").map(str::to_lowercase);
      let nav = args.get("includeNavigation").and_then(Value::as_bool).unwrap_or(false);
      let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(300) as usize;
      let matched: Vec<_> = list
        .services
        .iter()
        .filter(|x| nav || x.kind != "navigation")
        .filter(|x| filter.as_ref().is_none_or(|f| format!("{} {} {} {}", x.method, x.path, x.summary, x.group).to_lowercase().contains(f)))
        .collect();
      let mut out = vec![format!("{} {} — {} services matched (server {})", list.title, version, matched.len(), list.server_url)];
      out.extend(matched.iter().take(limit).map(|x| format!("{} {}  [{}; {}] {}", x.method, x.path, x.group, x.kind, x.summary)));
      if matched.len() > limit {
        out.push(format!("… {} more; narrow with filter.", matched.len() - limit));
      }
      Ok(out.join("\n"))
    }
    "wc_describe_service" => {
      let env = env(wc, args).await?;
      let c = WcClient::connect(wc, &env).await?;
      let domain = need("domain")?;
      let version = version(&c, &env, domain, s("version")).await?;
      let spec = catalog::spec(wc, &c, domain, &version, catalog::Freshness::MaxAge(SPEC_MAX_AGE)).await?;
      pretty(&catalog::describe(domain, &version, &spec, need("method")?, need("path")?)?)
    }
    "wc_call" => {
      let env = env(wc, args).await?;
      let spec = RequestSpec {
        method: s("method").unwrap_or("GET").to_uppercase(),
        url: need("url")?.to_string(),
        query: kv_list(args.get("query")),
        headers: kv_list(args.get("headers")),
        body: body_text(args.get("body")),
        extracts: extracts(args.get("extracts")),
        ..Default::default()
      };
      guard(&env, is_write(&spec.method), confirmed, &format!("{} {}", spec.method, spec.url))?;
      let r = runner::execute(wc, &env, &spec, &RunOptions { source, runtime: None, persist_extracts: true }).await.and_then(login_checked)?;
      pretty(&summarize(&r))
    }
    "wc_list_collections" => {
      let cols = store::list_collections(&wc.pool).await?;
      let out: Vec<Value> = cols
        .iter()
        .map(|c| {
          json!({
            "name": c.name, "id": c.id, "description": c.description,
            "requests": c.requests.iter().map(|r| json!({ "name": r.name, "id": r.id, "method": r.method, "url": r.url })).collect::<Vec<_>>(),
          })
        })
        .collect();
      pretty(&out)
    }
    "wc_get_request" => pretty(&store::find_request(&wc.pool, need("request")?).await?),
    "wc_save_request" => {
      let col_name = need("collection")?;
      let col_id = match store::get_collection(&wc.pool, col_name).await {
        Ok(c) => c.id,
        Err(_) => {
          store::save_collection(
            &wc.pool,
            &WcCollection { id: String::new(), name: col_name.into(), description: String::new(), variables: vec![], position: 0, requests: vec![], created_at: 0, updated_at: 0 },
          )
          .await?
        }
      };
      let existing = store::find_request(&wc.pool, &format!("{col_name}/{}", need("name")?)).await.ok();
      let r = WcRequest {
        id: existing.as_ref().map(|r| r.id.clone()).unwrap_or_default(),
        collection_id: col_id,
        name: need("name")?.into(),
        method: s("method").unwrap_or("GET").to_uppercase(),
        url: need("url")?.into(),
        query: kv_list(args.get("query")),
        headers: kv_list(args.get("headers")),
        body: body_text(args.get("body")),
        extracts: extracts(args.get("extracts")),
        notes: s("notes").unwrap_or_default().into(),
        position: 0,
        created_at: 0,
        updated_at: 0,
      };
      let saved = store::save_request(&wc.pool, &r).await?;
      Ok(format!("Saved \"{}\" in collection \"{}\" (id {}).", saved.name, col_name, saved.id))
    }
    "wc_run_saved" => {
      let env = env(wc, args).await?;
      let req = store::find_request(&wc.pool, need("request")?).await?;
      guard(&env, is_write(&req.method), confirmed, &format!("{} {} (\"{}\")", req.method, req.url, req.name))?;
      let r = runner::execute(wc, &env, &RequestSpec::from(&req), &RunOptions { source, runtime: None, persist_extracts: true }).await.and_then(login_checked)?;
      pretty(&summarize(&r))
    }
    "wc_run_collection" => {
      let env = env(wc, args).await?;
      let c = store::get_collection(&wc.pool, need("collection")?).await?;
      let writes: Vec<String> = c.requests.iter().filter(|r| is_write(&r.method)).map(|r| format!("{} \"{}\"", r.method, r.name)).collect();
      guard(&env, !writes.is_empty(), confirmed, &format!("collection \"{}\" with {}", c.name, writes.join(", ")))?;
      let stop = args.get("stopOnError").and_then(Value::as_bool).unwrap_or(true);
      let run = runner::run_collection(wc, &env, &c.id, None, stop, source, |_| {}).await?;
      if let Some(r) = run.results.iter().find(|r| r.response.session_expired || login_needed(&r.error)) {
        return Err(CoreError::Invalid(r.error.clone()));
      }
      pretty(&json!({
        "collection": run.collection, "env": run.env_name, "passed": run.passed, "failed": run.failed, "skipped": run.skipped,
        "results": run.results.iter().map(summarize).collect::<Vec<_>>(),
      }))
    }
    "wc_history" => {
      let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(30);
      let list = store::list_history(&wc.pool, limit, s("env"), s("search")).await?;
      let out: Vec<String> = list
        .iter()
        .map(|h| {
          format!(
            "#{} {} [{}] {} {} → {}{} ({} ms){}",
            h.id,
            h.env_name,
            h.source,
            h.method,
            h.url,
            h.status,
            if h.error.is_empty() { String::new() } else { format!(" error: {}", h.error) },
            h.duration_ms,
            if h.request_name.is_empty() { String::new() } else { format!(" «{}»", h.request_name) }
          )
        })
        .collect();
      Ok(if out.is_empty() { "No calls yet.".into() } else { out.join("\n") })
    }
    "wc_history_get" => {
      let id = args.get("id").and_then(Value::as_i64).ok_or_else(|| CoreError::Invalid("Missing required argument \"id\".".into()))?;
      let mut h = store::get_history(&wc.pool, id).await?;
      h.response_body = cut(&h.response_body);
      pretty(&h)
    }
    other => Err(CoreError::Invalid(format!("Unknown tool: {other}"))),
  }
}

/// The version to use: as given, else the environment's, else the domain's latest.

async fn version(c: &WcClient, env: &WcEnvironment, domain: &str, given: Option<&str>) -> Result<String> {
  if let Some(v) = given.and_then(catalog::norm_version) {
    return Ok(v);
  }
  let domains = catalog::domains(c).await?;
  let d = domains
    .iter()
    .find(|d| d.id.eq_ignore_ascii_case(domain))
    .ok_or_else(|| CoreError::NotFound(format!("No domain \"{domain}\". See wc_list_domains.")))?;
  if let Some(v) = catalog::norm_version(&env.api_version) {
    let n: u32 = v[1..].parse().unwrap_or(0);
    if n <= d.latest_version {
      return Ok(v);
    }
  }
  Ok(format!("v{}", d.latest_version))
}

/// A call that met an expired or missing login is an error, so the caller can sign in and retry.
fn login_checked(r: RunResult) -> Result<RunResult> {
  if r.response.session_expired || login_needed(&r.error) {
    return Err(CoreError::Invalid(r.error));
  }
  Ok(r)
}

/// Refuses a data-changing call without `confirm: true`.
fn guard(env: &WcEnvironment, writes: bool, confirmed: bool, what: &str) -> Result<()> {
  if writes && !confirmed {
    return Err(CoreError::Invalid(format!(
      "{what} would change data on Windchill \"{}\"{}. Ask the user, then call again with confirm: true.",
      env.name,
      if env.protected { " (a PROTECTED environment)" } else { "" }
    )));
  }
  Ok(())
}

fn cut(body: &str) -> String {
  if body.len() <= MAX_BODY {
    return body.to_string();
  }
  let mut end = MAX_BODY;
  while !body.is_char_boundary(end) {
    end -= 1;
  }
  format!("{}\n…(cut at {} of {} bytes; full body in singl history)", &body[..end], end, body.len())
}

fn summarize(r: &RunResult) -> Value {
  let body = match serde_json::from_str::<Value>(&r.response.body) {
    Ok(v) if r.response.body.len() <= MAX_BODY => v,
    _ => Value::String(cut(&r.response.body)),
  };
  let keep = ["content-type", "etag", "location", "odata-version"];
  json!({
    "historyId": r.history_id,
    "env": r.env_name,
    "request": r.request_name,
    "method": r.method,
    "url": r.url,
    "status": r.response.status,
    "durationMs": r.response.duration_ms,
    "csrfAdded": r.response.csrf_added,
    "sessionExpired": r.response.session_expired,
    "error": r.error,
    "headers": r.response.headers.iter().filter(|h| keep.contains(&h.key.to_lowercase().as_str())).map(|h| json!({ h.key.clone(): h.value })).collect::<Vec<_>>(),
    "extracted": r.extracted,
    "extractErrors": r.extract_errors,
    "body": body,
  })
}

fn pretty<T: serde::Serialize>(v: &T) -> Result<String> {
  serde_json::to_string_pretty(v).map_err(|e| CoreError::Invalid(e.to_string()))
}

/// `{ "k": "v" }` or `[{ "key", "value", "in"? }]` → rows.
fn kv_list(v: Option<&Value>) -> Vec<KeyValue> {
  match v {
    Some(Value::Object(m)) => m
      .iter()
      .map(|(k, v)| KeyValue::new(k, &v.as_str().map(String::from).unwrap_or_else(|| v.to_string())))
      .collect(),
    Some(Value::Array(_)) => serde_json::from_value(v.cloned().unwrap_or_default()).unwrap_or_default(),
    _ => vec![],
  }
}

fn body_text(v: Option<&Value>) -> String {
  match v {
    None | Some(Value::Null) => String::new(),
    Some(Value::String(s)) => s.clone(),
    Some(other) => serde_json::to_string_pretty(other).unwrap_or_default(),
  }
}

/// `{ "var": "path" }` or `[{ "var", "path" }]`.
fn extracts(v: Option<&Value>) -> Vec<Extract> {
  match v {
    Some(Value::Object(m)) => m
      .iter()
      .filter_map(|(k, p)| Some(Extract { var: k.clone(), path: p.as_str()?.to_string(), enabled: true }))
      .collect(),
    Some(Value::Array(_)) => serde_json::from_value(v.cloned().unwrap_or_default()).unwrap_or_default(),
    _ => vec![],
  }
}

/// The tools as MCP `tools/list` entries.
pub fn tool_list() -> Vec<Value> {
  let env = json!({ "type": "string", "description": "Windchill environment name from singl (see wc_list_environments). Optional when only one is enabled." });
  let domain = json!({ "type": "string", "description": "Domain id, e.g. \"ProdMgmt\", \"DocMgmt\", \"PTC\" (see wc_list_domains)." });
  let version = json!({ "type": "string", "description": "API version like \"v5\". Defaults to the environment's, else the domain's latest." });
  let s = json!({ "type": "string" });
  let kv = json!({ "description": "Object of name → value, or array of { key, value, in } rows (in: \"query\" or \"path\"; path rows fill {key} in the url).", "anyOf": [{ "type": "object", "additionalProperties": { "type": "string" } }, { "type": "array", "items": { "type": "object" } }] });
  let ex = json!({ "type": "object", "additionalProperties": { "type": "string" }, "description": "Variables to set from the response: { \"partId\": \"value[0].ID\" }. Paths are JSON paths; also \"header:ETag\" or \"status\". They are saved on the environment for later {{partId}} use." });
  let confirm = json!({ "type": "boolean", "description": "Required true for calls that change data (POST, PUT, PATCH, DELETE). Ask the user first." });
  let schema = |props: Value, required: &[&str]| json!({ "type": "object", "properties": props, "required": required });
  let tool = |name: &str, description: &str, input: Value| json!({ "name": name, "description": description, "inputSchema": input });

  vec![
    tool("wc_list_environments", "List Windchill environments configured in singl, with login state and variable names.", schema(json!({}), &[])),
    tool("wc_session_status", "Check whether the saved Windchill SSO login of an environment still works.", schema(json!({ "env": env }), &[])),
    tool("wc_list_domains", "List Windchill REST domains (ProdMgmt, DocMgmt, ChangeMgmt, PTC, ...) with their latest API version.", schema(json!({ "env": env }), &[])),
    tool(
      "wc_list_services",
      "List the REST services (method + path) of one domain, grouped by entity set, from Windchill's own OpenAPI docs. Navigation paths are hidden unless includeNavigation.",
      schema(json!({ "env": env, "domain": domain, "version": version, "filter": { "type": "string", "description": "Case-insensitive text to match in method, path, summary or group." }, "includeNavigation": { "type": "boolean" }, "limit": { "type": "integer" } }), &["domain"]),
    ),
    tool(
      "wc_describe_service",
      "Describe one service: parameters, request body schema and an example body, response schema, and the url template to call.",
      schema(json!({ "env": env, "domain": domain, "version": version, "method": s, "path": { "type": "string", "description": "Path exactly as wc_list_services shows it, e.g. /Parts('{PartId}')." } }), &["domain", "method", "path"]),
    ),
    tool(
      "wc_call",
      "Call any Windchill REST URL with the user's SSO session. CSRF_NONCE is added for writes automatically. url may use {{odata}} (…/Windchill/servlet/odata), {{baseUrl}} and environment variables.",
      schema(json!({ "env": env, "method": s, "url": { "type": "string", "description": "e.g. {{odata}}/v5/ProdMgmt/Parts or /servlet/odata/v5/ProdMgmt/Parts('{PartId}')" }, "query": kv, "headers": kv, "body": { "description": "JSON body (object or string)." }, "extracts": ex, "confirm": confirm }), &["url"]),
    ),
    tool("wc_list_collections", "List saved request collections and their requests.", schema(json!({}), &[])),
    tool("wc_get_request", "Show a saved request in full.", schema(json!({ "request": { "type": "string", "description": "Request id or \"Collection/Request name\"." } }), &["request"])),
    tool(
      "wc_save_request",
      "Save (create or replace by name) a request in a collection; the collection is created if missing.",
      schema(json!({ "collection": s, "name": s, "method": s, "url": s, "query": kv, "headers": kv, "body": { "description": "JSON body (object or string)." }, "extracts": ex, "notes": s }), &["collection", "name", "url"]),
    ),
    tool("wc_run_saved", "Run one saved request.", schema(json!({ "env": env, "request": { "type": "string", "description": "Request id or \"Collection/Request name\"." }, "confirm": confirm }), &["request"])),
    tool(
      "wc_run_collection",
      "Run every request of a collection in order, passing extracted variables along (chaining).",
      schema(json!({ "env": env, "collection": { "type": "string", "description": "Collection name or id." }, "stopOnError": { "type": "boolean" }, "confirm": confirm }), &["collection"]),
    ),
    tool("wc_history", "Recent Windchill calls (from the app and from here), newest first.", schema(json!({ "env": env, "search": s, "limit": { "type": "integer" } }), &[])),
    tool("wc_history_get", "One recorded call with its request and response.", schema(json!({ "id": { "type": "integer" } }), &["id"])),
  ]
}

//! `wc-mcp`: a Model Context Protocol server over stdio for Windchill REST
//! Services, on top of singl-core's `wc` module. It uses what the singl app's
//! Windchill API page set up: environments, the saved SSO login per
//! environment, collections and history (calls made here are recorded with
//! source "mcp").
//!
//! The database is `--db <path>`, else `SINGL_DB`, else the installed app's
//! `%APPDATA%\com.singl.app\singl.db`. Sessions and the catalog cache live in
//! the `wc` folder next to it. This server never migrates the database; open
//! the singl app once after updating so the Windchill tables exist.
//!
//! Safety: calls that change data (POST, PUT, PATCH, DELETE) need
//! `confirm: true`. `wc_login` opens a browser window for the user to sign in.
//!
//! Transport is newline-delimited JSON-RPC 2.0 on stdin/stdout; logs go to stderr.


use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use singl_core::wc::tools::{self, login_needed};
use singl_core::wc::{Wc, session};
use singl_core::{CoreError, Result};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{OnceCell, mpsc};

const SERVER_NAME: &str = "windchill";
const LATEST_PROTOCOL: &str = "2025-06-18";
const SUPPORTED_PROTOCOLS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
/// How long `wc_login` waits for the user to finish SSO.
const LOGIN_WAIT: Duration = Duration::from_secs(300);

struct Server {
  db_path: PathBuf,
  wc: OnceCell<Wc>,
}

#[tokio::main]
async fn main() {
  let server = Arc::new(Server { db_path: db_path(), wc: OnceCell::new() });

  let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
  let writer = tokio::spawn(async move {
    let mut out = tokio::io::stdout();
    while let Some(msg) = rx.recv().await {
      let mut line = msg.to_string();
      line.push('\n');
      if out.write_all(line.as_bytes()).await.is_err() || out.flush().await.is_err() {
        break;
      }
    }
  });

  let mut lines = BufReader::new(tokio::io::stdin()).lines();
  while let Ok(Some(line)) = lines.next_line().await {
    if line.trim().is_empty() {
      continue;
    }
    let msg: Value = match serde_json::from_str(&line) {
      Ok(v) => v,
      Err(e) => {
        let _ = tx.send(error_response(Value::Null, -32700, &format!("Parse error: {e}")));
        continue;
      }
    };
    let messages = match msg {
      Value::Array(items) => items,
      one => vec![one],
    };
    for msg in messages {
      let (server, tx) = (server.clone(), tx.clone());
      tokio::spawn(async move {
        if let Some(reply) = server.handle(msg).await {
          let _ = tx.send(reply);
        }
      });
    }
  }
  drop(tx);
  let _ = tokio::time::timeout(Duration::from_secs(30), writer).await;
}

impl Server {
  async fn handle(&self, msg: Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or_default();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let id = match id {
      Some(id) if !method.is_empty() => id,
      _ => return None,
    };
    let result = match method {
      "initialize" => {
        let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or(LATEST_PROTOCOL);
        let version = if SUPPORTED_PROTOCOLS.contains(&asked) { asked } else { LATEST_PROTOCOL };
        json!({
          "protocolVersion": version,
          "capabilities": { "tools": {} },
          "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
          "instructions": "Windchill REST Services (OData) through the user's saved SSO login from the singl app. \
            Start with wc_list_environments, then wc_list_domains / wc_list_services / wc_describe_service to find a service, \
            and wc_call to run it. CSRF_NONCE is added automatically for writes. Calls that change data need confirm: true — \
            ask the user first. If a tool says the user is not logged in or the session expired, call wc_login: it opens a \n browser window, waits for the user to sign in, and then the call can be retried.",
        })
      }
      "ping" => json!({}),
      "tools/list" => json!({ "tools": tool_list() }),
      "tools/call" => {
        let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
        let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
        if !tool_list().iter().any(|t| t["name"] == name) {
          return Some(error_response(id, -32602, &format!("Unknown tool: {name}")));
        }
        match self.call(name, &args).await {
          Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
          Err(e) => json!({ "content": [{ "type": "text", "text": e.to_string() }], "isError": true }),
        }
      }
      other => return Some(error_response(id, -32601, &format!("Method not found: {other}"))),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
  }

  async fn wc(&self) -> Result<&Wc> {
    self
      .wc
      .get_or_try_init(|| async {
        if !self.db_path.exists() {
          return Err(CoreError::NotFound(format!("singl database not found at {}. Pass --db or set SINGL_DB.", self.db_path.display())));
        }
        let options = SqliteConnectOptions::new()
          .filename(&self.db_path)
          .journal_mode(SqliteJournalMode::Wal)
          .foreign_keys(true)
          .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new().max_connections(2).connect_with(options).await?;
        let has: Option<String> = sqlx::query_scalar("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wc_environments'")
          .fetch_optional(&pool)
          .await?;
        if has.is_none() {
          return Err(CoreError::Invalid("The singl database has no Windchill tables yet. Open the updated singl app once.".into()));
        }
        Ok(Wc::new(pool, self.db_path.parent().map(PathBuf::from).unwrap_or_default()))
      })
      .await
  }

  async fn call(&self, name: &str, args: &Value) -> Result<String> {
    let wc = self.wc().await?;
    if name == "wc_login" {
      let env = tools::env(wc, args).await?;
      let st = session::login_standalone(wc, &env.id, LOGIN_WAIT).await?;
      return Ok(format!("{} ({}). Retry the call that needed the login.", st.message, env.name));
    }
    tools::call(wc, name, args, "mcp").await.map_err(|e| {
      let msg = e.to_string();
      if login_needed(&msg) {
        CoreError::Invalid(format!(
          "{msg} Call wc_login (it opens a browser window for the user to sign in), then retry this call."
        ))
      } else {
        e
      }
    })
  }
}

fn error_response(id: Value, code: i64, message: &str) -> Value {
  json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// The shared Windchill tools plus `wc_login`, which only this server has.
fn tool_list() -> Vec<Value> {
  let mut list = tools::tool_list();
  list.push(json!({
    "name": "wc_login",
    "description": "Sign the user in to a Windchill environment: opens a browser window at Windchill's SSO page and waits (up to 5 minutes) until the user has signed in, then saves the login for the other wc_* tools. Use it when a tool says the user is not logged in or the session expired; tell the user a sign-in window is opening.",
    "inputSchema": { "type": "object", "properties": { "env": { "type": "string", "description": "Windchill environment name. Optional when only one is enabled." } }, "required": [] },
  }));
  list
}

/// `--db <path>`, else `SINGL_DB`, else the installed app's database.
fn db_path() -> PathBuf {
  let mut args = std::env::args().skip(1);
  while let Some(arg) = args.next() {
    if arg == "--db" {
      if let Some(path) = args.next() {
        return PathBuf::from(path);
      }
    } else if let Some(path) = arg.strip_prefix("--db=") {
      return PathBuf::from(path);
    }
  }
  if let Ok(path) = std::env::var("SINGL_DB") {
    if !path.trim().is_empty() {
      return PathBuf::from(path);
    }
  }
  let base = std::env::var("APPDATA").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir());
  base.join(singl_core::modules::app_identifier()).join("singl.db")
}

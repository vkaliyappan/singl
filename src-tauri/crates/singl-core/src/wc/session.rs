//! The saved Windchill SSO login per environment.
//!
//! The user signs in once in a headed Edge window (the same Playwright MCP
//! browser App Tests uses, with its own profile per Windchill environment, so
//! the identity provider usually remembers the account). The browser's
//! `storageState` is saved under `<app data>/wc/sessions/`; calls send the
//! cookies that belong to the Windchill host. Cookie values never leave this
//! machine and are never logged.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::store::{self, WcEnvironment};
use super::{Wc, ensure_dir, file_stem};
use crate::assistant::Assistant;
use crate::uitest::session as ui;
use crate::{CoreError, Result};

const CODE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WcSessionStatus {
  pub env_id: String,
  pub exists: bool,
  /// Unix ms.
  pub saved_at: Option<i64>,
  pub verified_at: Option<i64>,
  pub valid: Option<bool>,
  pub login_open: bool,
  pub message: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Meta {
  saved_at: Option<i64>,
  verified_at: Option<i64>,
  valid: Option<bool>,
}

/// The environment whose Windchill login window is open.
static LOGIN: Mutex<Option<String>> = Mutex::new(None);

fn login_env() -> Option<String> {
  LOGIN.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn set_login(env: Option<String>) {
  *LOGIN.lock().unwrap_or_else(|e| e.into_inner()) = env;
}

fn invalid(msg: impl Into<String>) -> CoreError {
  CoreError::Invalid(msg.into())
}

// ---- files ------------------------------------------------------------------

pub fn sessions_dir(wc: &Wc) -> PathBuf {
  wc.root().join("sessions")
}

pub fn session_file(wc: &Wc, env_id: &str) -> PathBuf {
  sessions_dir(wc).join(format!("{}.json", file_stem(env_id)))
}

fn meta_file(wc: &Wc, env_id: &str) -> PathBuf {
  sessions_dir(wc).join(format!("{}.meta.json", file_stem(env_id)))
}

fn profile_dir(wc: &Wc, env_id: &str) -> PathBuf {
  wc.root().join("profiles").join(file_stem(env_id))
}

fn read_meta(wc: &Wc, env_id: &str) -> Meta {
  std::fs::read_to_string(meta_file(wc, env_id)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn write_meta(wc: &Wc, env_id: &str, meta: &Meta) -> Result<()> {
  ensure_dir(&sessions_dir(wc))?;
  std::fs::write(meta_file(wc, env_id), serde_json::to_string(meta).unwrap_or_default())?;
  Ok(())
}

/// Remembers whether the saved login worked on the last call.
pub fn record_check(wc: &Wc, env_id: &str, valid: bool) {
  let mut meta = read_meta(wc, env_id);
  if meta.valid == Some(valid) && meta.verified_at.is_some_and(|t| crate::uitest::now_ms() - t < 60_000) {
    return;
  }
  meta.verified_at = Some(crate::uitest::now_ms());
  meta.valid = Some(valid);
  let _ = write_meta(wc, env_id, &meta);
}

pub fn status(wc: &Wc, env_id: &str, message: &str) -> WcSessionStatus {
  let exists = session_file(wc, env_id).is_file();
  let meta = read_meta(wc, env_id);
  let message = if !message.is_empty() {
    message.to_string()
  } else if !exists {
    "Not logged in.".to_string()
  } else {
    match meta.valid {
      Some(true) => "Logged in.".to_string(),
      Some(false) => "Session expired. Log in again.".to_string(),
      None => "Login saved, not checked yet.".to_string(),
    }
  };
  WcSessionStatus {
    env_id: env_id.to_string(),
    exists,
    saved_at: meta.saved_at.filter(|_| exists),
    verified_at: meta.verified_at.filter(|_| exists),
    valid: meta.valid.filter(|_| exists),
    login_open: login_env().as_deref() == Some(env_id),
    message,
  }
}

// ---- cookies ----------------------------------------------------------------

/// The `Cookie` header for `url` from a saved `storageState`: only cookies whose
/// domain and path match, that have not expired. `None` when nothing matches.
pub fn cookie_header(state: &Value, url: &str) -> Option<String> {
  let host = ui::host_of(url);
  let host = host.split(':').next().unwrap_or_default().to_string();
  let path = {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let p = rest.find('/').map_or("/", |i| &rest[i..]);
    p.split(['?', '#']).next().unwrap_or("/").to_string()
  };
  let now = crate::db::now() as f64;
  let pairs: Vec<String> = state
    .get("cookies")?
    .as_array()?
    .iter()
    .filter(|c| {
      let domain = c.get("domain").and_then(Value::as_str).unwrap_or_default().trim_start_matches('.').to_lowercase();
      let cpath = c.get("path").and_then(Value::as_str).unwrap_or("/");
      let expires = c.get("expires").and_then(Value::as_f64).unwrap_or(-1.0);
      !domain.is_empty()
        && (host == domain || host.ends_with(&format!(".{domain}")))
        && path_matches(&path, cpath)
        && (expires <= 0.0 || expires > now)
    })
    .filter_map(|c| Some(format!("{}={}", c.get("name")?.as_str()?, c.get("value")?.as_str()?)))
    .collect();
  (!pairs.is_empty()).then(|| pairs.join("; "))
}

fn path_matches(req: &str, cookie: &str) -> bool {
  let cookie = if cookie.is_empty() { "/" } else { cookie };
  req == cookie || (req.starts_with(cookie) && (cookie.ends_with('/') || req[cookie.len()..].starts_with('/')))
}

/// The saved `storageState`, or a "log in" error.
pub fn load_state(wc: &Wc, env: &WcEnvironment) -> Result<Value> {
  let file = session_file(wc, &env.id);
  let text = std::fs::read_to_string(&file)
    .map_err(|_| invalid(format!("Not logged in to Windchill \"{}\". Log in from the Windchill API page first.", env.name)))?;
  serde_json::from_str(&text).map_err(|_| invalid(format!("The saved login for \"{}\" is unreadable. Log in again.", env.name)))
}

// ---- login window -----------------------------------------------------------

fn busy_check(env_id: &str) -> Result<()> {
  if crate::uitest::runner::active().is_some() {
    return Err(invalid("A UI test run is using the browser. Wait for it to finish."));
  }
  if let Some(e) = ui::login_env() {
    return Err(invalid(format!("An App Tests login window is open for \"{e}\". Finish or cancel it first.")));
  }
  match login_env() {
    Some(e) if e == env_id => Err(invalid("The login window is already open.")),
    Some(_) => Err(invalid("A Windchill login window is open for another environment. Finish or cancel it first.")),
    None => Ok(()),
  }
}

const SSO_ERROR: &str = "SSO_ERROR_PAGE";
/// Serializes everything that touches the login window: a poll that read the
/// page before a restart must not act on it after the restart.
static LOGIN_OP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Drops every cookie of the login window, so the identity providers show
/// their credential forms again instead of replaying a broken session.
const CLEAR_COOKIES_JS: &str = "async (page) => { await page.context().clearCookies(); return 'cleared'; }";

/// Returns "SSO_ERROR_PAGE <url>" when the login window shows Windchill's SAML
/// error page, else "ok <url>". The marker is split in the source on purpose:
/// the tool's reply echoes this code, and only the returned value may match.
const PAGE_STATE_JS: &str = "async (page) => { \
  const t = await page.title().catch(() => ''); \
  const b = await page.locator('body').innerText({ timeout: 2000 }).catch(() => ''); \
  const err = /FatalProfileException|opensaml::|SAML response reported an IdP error/i.test(t + ' ' + b); \
  return (err ? 'SSO_' + 'ERROR_PAGE ' : 'ok ') + page.url(); }";

/// Where the browser goes to sign in: Windchill's own UI. Starting SSO from an
/// OData URL does not reliably bring the browser back signed in.
fn landing(env: &WcEnvironment) -> String {
  format!("{}/app/", super::normalize_base(&env.base_url))
}

/// Opens a headed Edge at the environment for the user to sign in.
pub async fn login_start(a: &Arc<Assistant>, wc: &Wc, env_id: &str) -> Result<WcSessionStatus> {
  let env = store::get_environment(&wc.pool, env_id).await?;
  busy_check(&env.id)?;
  let _op = LOGIN_OP.lock().await;
  let out = wc.root().join("browser");
  ensure_dir(&out)?;
  let cfg = ui::server_config(&out, Some(&profile_dir(wc, &env.id)), false);
  let servers = ui::start_browser(a, cfg).await?;
  set_login(Some(env.id.clone()));
  // Start every login clean: a half-finished SSO session left in the profile
  // makes the identity provider skip the sign-in form and fail again.
  clear_cookies(a, &servers).await;
  if let Err(e) = ui::navigate(a, &servers, &landing(&env)).await {
    set_login(None);
    a.remove_transient_mcp(ui::SERVER).await;
    return Err(e);
  }
  Ok(status(wc, &env.id, "Sign in in the browser window. The login is saved as soon as Windchill answers."))
}

/// While the window is open: saves the login once the browser is back on
/// Windchill past the sign-in pages. Returns the status either way.
pub async fn login_poll(a: &Arc<Assistant>, wc: &Wc, env_id: &str) -> Result<WcSessionStatus> {
  let env = store::get_environment(&wc.pool, env_id).await?;
  if login_env().as_deref() != Some(env.id.as_str()) {
    return Ok(status(wc, &env.id, ""));
  }
  // Another poll or a restart is busy with the window: report, touch nothing.
  let Ok(_op) = LOGIN_OP.try_lock() else {
    return Ok(status(wc, &env.id, "Waiting for you to finish signing in…"));
  };
  if login_env().as_deref() != Some(env.id.as_str()) {
    return Ok(status(wc, &env.id, ""));
  }
  let servers = a.mcp_servers().await?;
  let Some(run) = ui::tool_named(a, &servers, "browser_run_code").await else {
    set_login(None);
    return Ok(status(wc, &env.id, "The login window was closed."));
  };
  let text = match a.mcp_clients.call(&servers, &run, json!({ "code": PAGE_STATE_JS }), Duration::from_secs(15)).await {
    Ok(t) => t,
    Err(_) => {
      set_login(None);
      a.remove_transient_mcp(ui::SERVER).await;
      return Ok(status(wc, &env.id, "The login window was closed."));
    }
  };
  // Windchill's Shibboleth can reject the identity provider's answer
  // ("opensaml::FatalProfileException … AuthnFailed"). The poll only reports
  // it: acting on the page from here raced with the user signing in.
  // Only the returned value counts: the reply also echoes the code that ran.
  let result = tool_result(&text);
  if result.starts_with(SSO_ERROR) {
    return Ok(status(wc, &env.id, "Windchill's sign-in failed (Authentication Failed). Press Restart sign-in to try again."));
  }
  let url = first_url(result).or_else(|| ui::page_url(&text)).unwrap_or_default();
  if ui::url_is_signed_in(&url, &env.base_url) {
    // Let the last redirects settle the session cookie.
    tokio::time::sleep(Duration::from_secs(2)).await;
    return login_finish(a, wc, &env.id).await;
  }
  Ok(status(wc, &env.id, "Waiting for you to finish signing in…"))
}

async fn clear_cookies(a: &Arc<Assistant>, servers: &[crate::assistant::settings::McpServerConfig]) {
  if let Some(run) = ui::tool_named(a, servers, "browser_run_code").await {
    let _ = a.mcp_clients.call(servers, &run, json!({ "code": CLEAR_COOKIES_JS }), CODE_TIMEOUT).await;
  }
}

async fn restart_in(a: &Arc<Assistant>, servers: &[crate::assistant::settings::McpServerConfig], env: &WcEnvironment) {
  clear_cookies(a, servers).await;
  let _ = ui::navigate(a, servers, &landing(env)).await;
}

/// The value a Playwright MCP `browser_run_code` call returned: the text under
/// `### Result`, unquoted. The reply also contains the code itself (`### Ran
/// Playwright code`), so markers must never be searched for in the whole reply.
fn tool_result(text: &str) -> &str {
  let Some(i) = text.find("### Result") else { return text.trim() };
  let rest = &text[i + "### Result".len()..];
  let end = rest.find("\n###").unwrap_or(rest.len());
  rest[..end].trim().trim_matches('"')
}

/// The user's "Restart sign-in": clears the window's cookies and starts SSO again.
pub async fn login_restart(a: &Arc<Assistant>, wc: &Wc, env_id: &str) -> Result<WcSessionStatus> {
  let env = store::get_environment(&wc.pool, env_id).await?;
  if login_env().as_deref() != Some(env.id.as_str()) {
    return Err(invalid("No login window is open for this environment."));
  }
  let _op = LOGIN_OP.lock().await;
  let servers = a.mcp_servers().await?;
  restart_in(a, &servers, &env).await;
  Ok(status(wc, &env.id, "Sign-in started over. Enter your credentials in the browser window."))
}

fn first_url(text: &str) -> Option<String> {
  let i = text.find("http")?;
  let url: String = text[i..].chars().take_while(|c| !c.is_whitespace() && *c != '"' && *c != '\'').collect();
  url.contains("://").then_some(url)
}

/// Saves the open browser's cookies as the environment's login and closes it.
pub async fn login_finish(a: &Arc<Assistant>, wc: &Wc, env_id: &str) -> Result<WcSessionStatus> {
  let env = store::get_environment(&wc.pool, env_id).await?;
  if login_env().as_deref() != Some(env.id.as_str()) {
    return Err(invalid("No login window is open for this environment."));
  }
  let servers = a.mcp_servers().await?;
  let run = ui::tool_named(a, &servers, "browser_run_code")
    .await
    .ok_or_else(|| invalid("The browser has no run-code tool, so the login cannot be read."))?;
  let text = a.mcp_clients.call(&servers, &run, json!({ "code": STATE_JS }), CODE_TIMEOUT).await?;
  let state = ui::extract_storage_state(&text).ok_or_else(|| invalid("Could not read the browser's login. Is the window still open?"))?;
  save_state(wc, &env, &state)?;
  set_login(None);
  a.remove_transient_mcp(ui::SERVER).await;
  Ok(verify_saved(wc, &env).await)
}

const STATE_JS: &str = "async (page) => JSON.stringify(await page.context().storageState())";

/// Saves a browser's `storageState` as the environment's login.
fn save_state(wc: &Wc, env: &WcEnvironment, state: &Value) -> Result<()> {
  if cookie_header(state, &landing(env)).is_none() {
    return Err(invalid("No Windchill cookies yet. Finish signing in, then try again."));
  }
  ensure_dir(&sessions_dir(wc))?;
  std::fs::write(session_file(wc, &env.id), serde_json::to_string(state).unwrap_or_default())?;
  write_meta(wc, &env.id, &Meta { saved_at: Some(crate::uitest::now_ms()), verified_at: None, valid: None })?;
  super::client::forget_nonce(&env.id);
  Ok(())
}

/// Calls Windchill with the just-saved login and reports the result.
async fn verify_saved(wc: &Wc, env: &WcEnvironment) -> WcSessionStatus {
  let valid = match super::client::WcClient::connect(wc, env).await {
    Ok(c) => c.check().await.unwrap_or(false),
    Err(_) => false,
  };
  record_check(wc, &env.id, valid);
  status(wc, &env.id, if valid { "Logged in." } else { "Login saved, but Windchill did not accept it. Try again." })
}

/// Login without the singl window (the `wc-mcp` server's `wc_login`): opens
/// its own Edge (Playwright MCP, the environment's profile), waits until the
/// user is back on Windchill or `wait` passes, saves the login, closes Edge.
pub async fn login_standalone(wc: &Wc, env_id: &str, wait: Duration) -> Result<WcSessionStatus> {
  use crate::assistant::mcp::client::McpClients;
  let env = store::get_environment(&wc.pool, env_id).await?;
  let out = wc.root().join("browser");
  ensure_dir(&out)?;
  let mut cfg = ui::server_config(&out, Some(&profile_dir(wc, &env.id)), false);
  cfg.name = "wclogin".into();
  let servers = vec![cfg];
  let clients = McpClients::default();
  let tools = clients.server_tools(&servers).await;
  let named = |prefix: &str| tools.iter().find(|t| t.original.starts_with(prefix)).map(|t| t.name.clone());
  let (Some(run), Some(nav)) = (named("browser_run_code"), named("browser_navigate")) else {
    clients.shutdown_all().await;
    return Err(invalid("Could not start the browser (Playwright MCP). Node.js with npx and Microsoft Edge must be installed."));
  };
  let result = async {
    clients.call(&servers, &run, json!({ "code": CLEAR_COOKIES_JS }), CODE_TIMEOUT).await?;
    clients.call(&servers, &nav, json!({ "url": landing(&env) }), Duration::from_secs(120)).await?;
    let deadline = std::time::Instant::now() + wait;
    loop {
      tokio::time::sleep(Duration::from_millis(2500)).await;
      let text = clients
        .call(&servers, &run, json!({ "code": PAGE_STATE_JS }), Duration::from_secs(15))
        .await
        .map_err(|_| invalid("The login window was closed before signing in finished."))?;
      let url = first_url(tool_result(&text)).unwrap_or_default();
      if ui::url_is_signed_in(&url, &env.base_url) {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let text = clients.call(&servers, &run, json!({ "code": STATE_JS }), CODE_TIMEOUT).await?;
        let state = ui::extract_storage_state(&text).ok_or_else(|| invalid("Could not read the browser's login."))?;
        save_state(wc, &env, &state)?;
        return Ok(());
      }
      if std::time::Instant::now() >= deadline {
        return Err(invalid(format!("Sign-in to Windchill \"{}\" was not finished within {} minutes.", env.name, wait.as_secs() / 60)));
      }
    }
  }
  .await;
  clients.shutdown_all().await;
  result?;
  Ok(verify_saved(wc, &env).await)
}

pub async fn login_cancel(a: &Arc<Assistant>, wc: &Wc, env_id: &str) -> Result<WcSessionStatus> {
  if login_env().is_some() {
    set_login(None);
    a.remove_transient_mcp(ui::SERVER).await;
  }
  Ok(status(wc, env_id, ""))
}

/// Calls Windchill with the saved login and records whether it still works.
pub async fn check(wc: &Wc, env_id: &str) -> Result<WcSessionStatus> {
  let env = store::get_environment(&wc.pool, env_id).await?;
  if !session_file(wc, &env.id).is_file() {
    return Ok(status(wc, &env.id, ""));
  }
  let valid = super::client::WcClient::connect(wc, &env).await?.check().await?;
  record_check(wc, &env.id, valid);
  Ok(status(wc, &env.id, ""))
}

/// Forgets the saved login and the browser profile (the IdP will ask again).
pub async fn clear(a: &Arc<Assistant>, wc: &Wc, env_id: &str) -> Result<WcSessionStatus> {
  if login_env().as_deref() == Some(env_id) {
    login_cancel(a, wc, env_id).await?;
  }
  let _ = std::fs::remove_file(session_file(wc, env_id));
  let _ = std::fs::remove_file(meta_file(wc, env_id));
  let _ = std::fs::remove_dir_all(profile_dir(wc, env_id));
  super::client::forget_nonce(env_id);
  Ok(status(wc, env_id, "Logged out."))
}

/// Removes everything kept on disk for an environment that is being deleted.
pub fn purge(wc: &Wc, env_id: &str) {
  let _ = std::fs::remove_file(session_file(wc, env_id));
  let _ = std::fs::remove_file(meta_file(wc, env_id));
  let _ = std::fs::remove_dir_all(profile_dir(wc, env_id));
  let _ = std::fs::remove_dir_all(super::catalog::cache_dir(wc, env_id));
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_the_returned_value_is_read() {
    let reply = "### Result\n\"ok https://idp.example.com/idp/SSO.saml2\"\n### Ran Playwright code\n```js\nawait (async (page) => { return err ? 'SSO_ERROR_PAGE ' : 'ok ' })(page);\n```\n### Page\n- Page URL: https://idp.example.com/idp/SSO.saml2";
    let r = tool_result(reply);
    assert!(!r.starts_with(SSO_ERROR), "{r}");
    assert_eq!(first_url(r).as_deref(), Some("https://idp.example.com/idp/SSO.saml2"));
    let err = "### Result\n\"SSO_ERROR_PAGE https://wc.example.com/Shibboleth.sso/SAML2/POST\"\n### Ran Playwright code";
    assert!(tool_result(err).starts_with(SSO_ERROR));
    assert!(!PAGE_STATE_JS.contains(SSO_ERROR), "the probe must not contain the marker literally");
  }

  #[test]
  fn cookie_header_keeps_only_matching_live_cookies() {
    let state = json!({ "cookies": [
      { "name": "JSESSIONID", "value": "a", "domain": "wc.example.com", "path": "/Windchill", "expires": -1 },
      { "name": "Affinity", "value": "b", "domain": "wc.example.com", "path": "/", "expires": -1 },
      { "name": "shared", "value": "c", "domain": ".example.com", "path": "/", "expires": 4102444800.0 },
      { "name": "old", "value": "d", "domain": "wc.example.com", "path": "/", "expires": 1.0 },
      { "name": "idp", "value": "e", "domain": "login.microsoftonline.com", "path": "/", "expires": -1 },
      { "name": "other", "value": "f", "domain": "wc.example.com", "path": "/Windchill2", "expires": -1 }
    ]});
    assert_eq!(
      cookie_header(&state, "https://wc.example.com/Windchill/servlet/odata/").as_deref(),
      Some("JSESSIONID=a; Affinity=b; shared=c")
    );
    assert_eq!(cookie_header(&state, "https://elsewhere.com/x"), None);
    assert!(path_matches("/Windchill", "/Windchill"));
    assert!(!path_matches("/Windchillx", "/Windchill"));
  }
}

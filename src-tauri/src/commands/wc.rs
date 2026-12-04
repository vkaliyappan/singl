//! Windchill API workbench (singl-core `wc`): environments, SSO login,
//! service catalog, sending requests, collections and history.
//! Collection runs report each step as the event `wc://run-step`.

use std::path::PathBuf;

use singl_core::jobs::until_cancelled;
use singl_core::wc::catalog::{self, Domain, DomainServices, ServiceDetail};
use singl_core::wc::client::WcClient;
use singl_core::wc::runner::{self, CollectionRun, RequestSpec, RunOptions, RunResult};
use singl_core::wc::session::{self, WcSessionStatus};
use singl_core::wc::store::{self, HistoryEntry, WcCollection, WcEnvironment, WcRequest};
use singl_core::wc::Wc;
use tauri::{AppHandle, Emitter, State};

use crate::error::IpcResult;
use crate::state::AppState;

async fn wc(state: &AppState) -> Wc {
  Wc::new(state.db().await, state.db_path.parent().map(PathBuf::from).unwrap_or_default())
}

async fn client(w: &Wc, env_id: &str) -> IpcResult<WcClient> {
  let env = store::get_environment(&w.pool, env_id).await?;
  Ok(WcClient::connect(w, &env).await?)
}

// ---- environments -------------------------------------------------------------

#[tauri::command]
pub async fn wc_envs_list(state: State<'_, AppState>) -> IpcResult<Vec<WcEnvironment>> {
  Ok(store::list_environments(&state.db().await).await?)
}

#[tauri::command]
pub async fn wc_env_save(state: State<'_, AppState>, env: WcEnvironment) -> IpcResult<WcEnvironment> {
  let w = wc(&state).await;
  // A changed base URL makes the saved login and catalog belong to another server.
  if !env.id.is_empty() {
    if let Ok(old) = store::get_environment(&w.pool, &env.id).await {
      if singl_core::wc::normalize_base(&old.base_url) != singl_core::wc::normalize_base(&env.base_url) {
        session::purge(&w, &env.id);
      }
    }
  }
  Ok(store::save_environment(&w.pool, &env).await?)
}

#[tauri::command]
pub async fn wc_env_delete(state: State<'_, AppState>, id: String) -> IpcResult<()> {
  let w = wc(&state).await;
  session::purge(&w, &id);
  Ok(store::delete_environment(&w.pool, &id).await?)
}

// ---- session ----------------------------------------------------------------------

#[tauri::command]
pub async fn wc_session_status(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::status(&wc(&state).await, &env_id, ""))
}

#[tauri::command]
pub async fn wc_session_login_start(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::login_start(&state.assistant, &wc(&state).await, &env_id).await?)
}

/// Saves the login on its own once the browser is back on Windchill.
#[tauri::command]
pub async fn wc_session_login_poll(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::login_poll(&state.assistant, &wc(&state).await, &env_id).await?)
}

/// Clears the login window's cookies and starts SSO again.
#[tauri::command]
pub async fn wc_session_login_restart(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::login_restart(&state.assistant, &wc(&state).await, &env_id).await?)
}

#[tauri::command]
pub async fn wc_session_login_finish(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::login_finish(&state.assistant, &wc(&state).await, &env_id).await?)
}

#[tauri::command]
pub async fn wc_session_login_cancel(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::login_cancel(&state.assistant, &wc(&state).await, &env_id).await?)
}

#[tauri::command]
pub async fn wc_session_check(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::check(&wc(&state).await, &env_id).await?)
}

#[tauri::command]
pub async fn wc_session_clear(state: State<'_, AppState>, env_id: String) -> IpcResult<WcSessionStatus> {
  Ok(session::clear(&state.assistant, &wc(&state).await, &env_id).await?)
}

// ---- catalog ------------------------------------------------------------------------

#[tauri::command]
pub async fn wc_domains(state: State<'_, AppState>, env_id: String) -> IpcResult<Vec<Domain>> {
  let w = wc(&state).await;
  Ok(catalog::domains(&client(&w, &env_id).await?).await?)
}

#[tauri::command]
pub async fn wc_services(
  state: State<'_, AppState>,
  env_id: String,
  domain: String,
  version: String,
  refresh: Option<bool>,
) -> IpcResult<DomainServices> {
  let w = wc(&state).await;
  let c = client(&w, &env_id).await?;
  // refresh = fetch from Windchill now; otherwise the cached copy answers instantly
  // and the page asks again with refresh to pick up new services.
  let live = refresh.unwrap_or(false);
  let age = if live { None } else { catalog::cache_age(&w, &env_id, &domain, &version) };
  let fresh = if live { catalog::Freshness::Live } else { catalog::Freshness::Cached };
  let spec = catalog::spec(&w, &c, &domain, &version, fresh).await?;
  let mut out = catalog::services(&domain, &catalog::norm_version(&version).unwrap_or(version), &spec);
  out.cache_age_secs = age;
  Ok(out)
}

#[tauri::command]
pub async fn wc_service_detail(
  state: State<'_, AppState>,
  env_id: String,
  domain: String,
  version: String,
  method: String,
  path: String,
) -> IpcResult<ServiceDetail> {
  let w = wc(&state).await;
  let c = client(&w, &env_id).await?;
  let spec = catalog::spec(&w, &c, &domain, &version, catalog::Freshness::Cached).await?;
  Ok(catalog::describe(&domain, &catalog::norm_version(&version).unwrap_or(version), &spec, &method, &path)?)
}

/// A domain's `$metadata` EDMX XML (cached; `refresh` fetches it again).
#[tauri::command]
pub async fn wc_metadata(
  state: State<'_, AppState>,
  env_id: String,
  domain: String,
  version: String,
  refresh: Option<bool>,
) -> IpcResult<String> {
  let w = wc(&state).await;
  let c = client(&w, &env_id).await?;
  let fresh = if refresh.unwrap_or(false) { catalog::Freshness::Live } else { catalog::Freshness::Cached };
  Ok(catalog::metadata(&w, &c, &domain, &version, fresh).await?)
}

#[tauri::command]
pub async fn wc_cache_clear(state: State<'_, AppState>, env_id: String, domain: Option<String>) -> IpcResult<()> {
  catalog::clear_cache(&wc(&state).await, &env_id, domain.as_deref());
  Ok(())
}

// ---- sending ----------------------------------------------------------------------------

/// Sends a request. With `jobId`, `job_cancel(jobId)` abandons it.
#[tauri::command]
pub async fn wc_send(state: State<'_, AppState>, env_id: String, spec: RequestSpec, job_id: Option<String>) -> IpcResult<RunResult> {
  let w = wc(&state).await;
  let env = store::get_environment(&w.pool, &env_id).await?;
  let job = match job_id.filter(|id| !id.is_empty()) {
    Some(id) => state.jobs.start_with_id(id),
    None => state.jobs.start(),
  };
  let opts = RunOptions::default();
  let work = runner::execute(&w, &env, &spec, &opts);
  Ok(until_cancelled(&job.token, work).await?)
}

/// Runs a collection in order; every finished request is emitted as `wc://run-step`.
#[tauri::command]
pub async fn wc_collection_run(
  app: AppHandle,
  state: State<'_, AppState>,
  env_id: String,
  collection_id: String,
  only: Option<Vec<String>>,
  stop_on_error: Option<bool>,
  job_id: Option<String>,
) -> IpcResult<CollectionRun> {
  let w = wc(&state).await;
  let env = store::get_environment(&w.pool, &env_id).await?;
  let job = match job_id.filter(|id| !id.is_empty()) {
    Some(id) => state.jobs.start_with_id(id),
    None => state.jobs.start(),
  };
  let work = runner::run_collection(&w, &env, &collection_id, only.as_deref(), stop_on_error.unwrap_or(true), "run", |step| {
    let _ = app.emit("wc://run-step", step);
  });
  Ok(until_cancelled(&job.token, work).await?)
}

// ---- collections -----------------------------------------------------------------------------

#[tauri::command]
pub async fn wc_collections_list(state: State<'_, AppState>) -> IpcResult<Vec<WcCollection>> {
  Ok(store::list_collections(&state.db().await).await?)
}

/// Creates or updates a collection's name, description and variables; returns its id.
#[tauri::command]
pub async fn wc_collection_save(state: State<'_, AppState>, collection: WcCollection) -> IpcResult<String> {
  Ok(store::save_collection(&state.db().await, &collection).await?)
}

#[tauri::command]
pub async fn wc_collection_delete(state: State<'_, AppState>, id: String) -> IpcResult<()> {
  Ok(store::delete_collection(&state.db().await, &id).await?)
}

#[tauri::command]
pub async fn wc_collection_export(state: State<'_, AppState>, id: String) -> IpcResult<String> {
  Ok(store::export_collection(&state.db().await, &id).await?)
}

#[tauri::command]
pub async fn wc_collection_import(state: State<'_, AppState>, json: String) -> IpcResult<String> {
  Ok(store::import_collection(&state.db().await, &json).await?)
}

#[tauri::command]
pub async fn wc_request_save(state: State<'_, AppState>, request: WcRequest) -> IpcResult<WcRequest> {
  Ok(store::save_request(&state.db().await, &request).await?)
}

#[tauri::command]
pub async fn wc_request_delete(state: State<'_, AppState>, id: String) -> IpcResult<()> {
  Ok(store::delete_request(&state.db().await, &id).await?)
}

#[tauri::command]
pub async fn wc_requests_reorder(state: State<'_, AppState>, collection_id: String, ids: Vec<String>) -> IpcResult<()> {
  Ok(store::reorder_requests(&state.db().await, &collection_id, &ids).await?)
}

// ---- history ------------------------------------------------------------------------------------

#[tauri::command]
pub async fn wc_history_list(
  state: State<'_, AppState>,
  limit: Option<i64>,
  env: Option<String>,
  search: Option<String>,
) -> IpcResult<Vec<HistoryEntry>> {
  Ok(store::list_history(&state.db().await, limit.unwrap_or(200), env.as_deref(), search.as_deref()).await?)
}

#[tauri::command]
pub async fn wc_history_get(state: State<'_, AppState>, id: i64) -> IpcResult<HistoryEntry> {
  Ok(store::get_history(&state.db().await, id).await?)
}

#[tauri::command]
pub async fn wc_history_clear(state: State<'_, AppState>) -> IpcResult<()> {
  Ok(store::clear_history(&state.db().await).await?)
}

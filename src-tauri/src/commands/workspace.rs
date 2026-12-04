use singl_core::db;
use singl_core::workspace::Workspace;
use tauri::State;

use crate::error::IpcResult;
use crate::state::AppState;

#[tauri::command]
pub fn workspace_root_get(state: State<'_, AppState>) -> Option<String> {
  let workspace = state.workspace.read().unwrap_or_else(|e| e.into_inner());
  workspace.root().map(|root| root.display().to_string())
}

/// Sets the folder that holds `twx-entities/`, `repo/`, `bundles/`, `export/`, `backup/` and the ThingWorx sources.
#[tauri::command]
/// Also creates the folders this build's modules use; returns the ones it made.
pub async fn workspace_root_set(state: State<'_, AppState>, root: String) -> IpcResult<Vec<String>> {
  let root = root.trim().to_string();
  if !root.is_empty() && !std::path::Path::new(&root).is_dir() {
    return Err(singl_core::CoreError::NotFound(format!("{root} is not a folder")).into());
  }
  db::settings::set_workspace_root(&state.db().await, &root).await?;
  let workspace = Workspace::new(Some(root.into()));
  let made = workspace
    .create_module_dirs()
    .map_err(|e| singl_core::CoreError::Invalid(format!("Saved, but could not create the module folders: {e}")))?;
  *state.workspace.write().unwrap_or_else(|e| e.into_inner()) = workspace;
  Ok(made)
}

/// Opens a web or mail link in the default browser or mail app. Links in the
/// app (chat answers, docs) use it: the webview itself opens no new windows.
#[tauri::command]
pub fn open_external(url: String) -> IpcResult<()> {
  let url = url.trim();
  let lower = url.to_ascii_lowercase();
  let allowed = lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:");
  if !allowed || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
    return Err(singl_core::CoreError::Invalid("Only http(s) and mailto links can be opened.".into()).into());
  }
  #[cfg(windows)]
  let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
  #[cfg(target_os = "macos")]
  let r = std::process::Command::new("open").arg(url).spawn();
  #[cfg(all(unix, not(target_os = "macos")))]
  let r = std::process::Command::new("xdg-open").arg(url).spawn();
  r?;
  Ok(())
}

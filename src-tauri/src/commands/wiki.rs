//! Azure DevOps wiki (singl-core `wiki`): the page tree, drafts, sync and
//! export, publishing. Sync and export report progress as `wiki://sync`.

use singl_core::wiki::lint::{self, Issue};
use singl_core::wiki::{ExportReport, PageView, PublishResult, SyncReport, TreeView, Wiki};
use tauri::{AppHandle, Emitter, State};

use crate::error::IpcResult;
use crate::state::AppState;

async fn wiki(state: &AppState) -> IpcResult<Wiki> {
  let workspace = state.workspace.read().unwrap_or_else(|e| e.into_inner()).clone();
  Ok(Wiki::open(&state.db().await, &workspace).await?)
}

#[tauri::command]
pub async fn wiki_tree(state: State<'_, AppState>) -> IpcResult<TreeView> {
  Ok(wiki(&state).await?.tree().await?)
}

#[tauri::command]
pub async fn wiki_sync(app: AppHandle, state: State<'_, AppState>) -> IpcResult<SyncReport> {
  let w = wiki(&state).await?;
  Ok(w.sync(&move |p| {
    let _ = app.emit("wiki://sync", p);
  })
  .await?)
}

#[tauri::command]
pub async fn wiki_export(app: AppHandle, state: State<'_, AppState>, folder: Option<String>, drafts: bool) -> IpcResult<ExportReport> {
  let w = wiki(&state).await?;
  let dest = folder.map(|f| f.trim().to_string()).filter(|f| !f.is_empty()).map(std::path::PathBuf::from);
  Ok(w
    .export(dest, drafts, &move |p| {
      let _ = app.emit("wiki://sync", p);
    })
    .await?)
}

#[tauri::command]
pub async fn wiki_page(state: State<'_, AppState>, path: String) -> IpcResult<PageView> {
  Ok(wiki(&state).await?.page(&path).await?)
}

#[tauri::command]
pub async fn wiki_save(state: State<'_, AppState>, path: String, content: String) -> IpcResult<PageView> {
  Ok(wiki(&state).await?.save(&path, &content).await?)
}

#[tauri::command]
pub async fn wiki_discard(state: State<'_, AppState>, path: String) -> IpcResult<()> {
  Ok(wiki(&state).await?.discard(&path).await?)
}

#[tauri::command]
pub async fn wiki_create(state: State<'_, AppState>, parent: String, title: String, content: String) -> IpcResult<PageView> {
  Ok(wiki(&state).await?.create(&parent, &title, &content).await?)
}

#[tauri::command]
pub async fn wiki_publish(state: State<'_, AppState>, path: String, force: bool, comment: String) -> IpcResult<PublishResult> {
  Ok(wiki(&state).await?.publish(&path, force, &comment).await?)
}

#[tauri::command]
pub async fn wiki_publish_all(state: State<'_, AppState>, force: bool, comment: String) -> IpcResult<Vec<PublishResult>> {
  Ok(wiki(&state).await?.publish_all(force, &comment).await?)
}

#[tauri::command]
pub async fn wiki_move(state: State<'_, AppState>, path: String, new_parent: String, new_title: String) -> IpcResult<String> {
  Ok(wiki(&state).await?.move_page(&path, &new_parent, &new_title, "").await?)
}

#[tauri::command]
pub async fn wiki_delete(state: State<'_, AppState>, path: String) -> IpcResult<usize> {
  Ok(wiki(&state).await?.delete(&path, "").await?)
}

/// Opens a wiki or page address in the default browser.
#[tauri::command]
pub async fn wiki_open_url(state: State<'_, AppState>, url: String) -> IpcResult<()> {
  Ok(wiki(&state).await?.open_in_browser(&url)?)
}

/// Markdown checks, plus images missing from the mirror (when a wiki is set up).
#[tauri::command]
pub async fn wiki_check(state: State<'_, AppState>, content: String) -> IpcResult<Vec<Issue>> {
  match wiki(&state).await {
    Ok(w) => Ok(w.check(&content)?),
    Err(_) => Ok(lint::check(&content)),
  }
}

/// An attachment as a `data:` URL for the editor.
#[tauri::command]
pub async fn wiki_attachment(state: State<'_, AppState>, name: String) -> IpcResult<String> {
  let bytes = wiki(&state).await?.attachment(&name).await?;
  Ok(singl_core::wiki::data_url(&name, &bytes))
}

/// Stores a pasted or dropped image for a draft; returns its `/.attachments/…` path.
#[tauri::command]
pub async fn wiki_attachment_add(state: State<'_, AppState>, name: String, data: String) -> IpcResult<String> {
  let bytes = singl_core::wiki::decode_data(&data)?;
  Ok(wiki(&state).await?.add_attachment(&name, &bytes).await?)
}

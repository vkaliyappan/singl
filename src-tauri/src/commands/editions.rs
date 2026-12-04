//! Build Editions page: edition files (editions/<id>.json in the singl
//! checkout) and running `pnpm release` for one of them, or for the full app.
//! The module list in an edition is nav hrefs; see src/lib/modules.ts and
//! singl_core::modules for how a build honours it.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use singl_core::jobs::JobEvent;
use singl_core::CoreError;
use tauri::ipc::Channel;
use tauri::State;

use crate::error::IpcResult;
use crate::state::AppState;

#[cfg(windows)]
use std::os::windows::process::CommandExt as _;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// One build runs at a time: they share target/ and out/.
static BUILDING: AtomicBool = AtomicBool::new(false);

/// The running build's job id and output so far, so a page opened (or reloaded)
/// mid-build can show it and cancel it.
static CURRENT: Mutex<Option<CurrentBuild>> = Mutex::new(None);
const MAX_LOG: usize = 4000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentBuild {
  pub job_id: String,
  pub log: Vec<String>,
}

fn remember(line: &str) {
  if let Some(cur) = CURRENT.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
    if cur.log.len() >= MAX_LOG {
      cur.log.remove(0);
    }
    cur.log.push(line.to_string());
  }
}

/// The build running now, if any.
#[tauri::command]
pub fn editions_build_current() -> Option<CurrentBuild> {
  CURRENT.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edition {
  pub id: String,
  pub name: String,
  /// The only "version" key in the file: singl-release bumps it with a text swap.
  pub version: String,
  pub product_name: String,
  pub identifier: String,
  #[serde(default)]
  pub update_dir: String,
  /// Nav hrefs built into this edition.
  pub modules: Vec<String>,
  /// Every nav href that existed when the edition was last saved, so the page
  /// can flag modules added since.
  #[serde(default)]
  pub seen: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseApp {
  pub product_name: String,
  pub version: String,
  pub identifier: String,
}

/// An MCP server binary in singl-core (src/bin/<name>.rs, name ending in
/// `-mcp`). Found by scanning, so a new one shows up on the page by itself.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpBinary {
  /// Module id in an edition: `mcp:<name>`.
  pub id: String,
  pub name: String,
  /// The first sentence of the file's `//!` doc comment.
  pub description: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditionsInfo {
  pub root: String,
  pub base: BaseApp,
  pub mcp_servers: Vec<McpBinary>,
  pub editions: Vec<Edition>,
  /// Edition files that could not be read, as "file: reason".
  pub problems: Vec<String>,
}

fn invalid(msg: impl Into<String>) -> CoreError {
  CoreError::Invalid(msg.into())
}

fn is_checkout(dir: &Path) -> bool {
  dir.join("src-tauri").join("tauri.conf.json").is_file() && dir.join("package.json").is_file()
}

fn checkout(root: &str) -> Result<PathBuf, CoreError> {
  let dir = PathBuf::from(root.trim());
  if root.trim().is_empty() || !is_checkout(&dir) {
    return Err(invalid(format!("{} is not a singl checkout (no src-tauri/tauri.conf.json).", root.trim())));
  }
  Ok(dir)
}

fn valid_id(id: &str) -> bool {
  !id.is_empty()
    && id.len() <= 40
    && !id.starts_with('-')
    && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn valid_semver(v: &str) -> bool {
  let parts: Vec<&str> = v.split('.').collect();
  parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

fn base_app(root: &Path) -> Result<BaseApp, CoreError> {
  let path = root.join("src-tauri").join("tauri.conf.json");
  let text = std::fs::read_to_string(&path)?;
  let conf: Value = serde_json::from_str(&text).map_err(|e| invalid(format!("{}: {e}", path.display())))?;
  let field = |k: &str| conf[k].as_str().unwrap_or("").to_string();
  Ok(BaseApp { product_name: field("productName"), version: field("version"), identifier: field("identifier") })
}

fn mcp_binaries(root: &Path) -> Vec<McpBinary> {
  let dir = root.join("src-tauri").join("crates").join("singl-core").join("src").join("bin");
  let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
  let mut out: Vec<McpBinary> = entries
    .flatten()
    .map(|e| e.path())
    .filter_map(|path| {
      let name = path.file_stem()?.to_str()?.to_string();
      if path.extension()? != "rs" || !name.ends_with("-mcp") {
        return None;
      }
      let text = std::fs::read_to_string(&path).unwrap_or_default();
      let doc: Vec<&str> = text
        .lines()
        .map_while(|l| l.strip_prefix("//!"))
        .map(str::trim)
        .take_while(|l| !l.is_empty())
        .collect();
      let doc = doc.join(" ");
      let doc = doc.strip_prefix(&format!("`{name}`:")).unwrap_or(&doc).trim();
      let sentence = doc.split_inclusive(". ").next().unwrap_or(doc).trim();
      let description = sentence.strip_prefix("a ").or_else(|| sentence.strip_prefix("A ")).unwrap_or(sentence);
      Some(McpBinary { id: format!("mcp:{name}"), name, description: description.trim_end_matches('.').to_string() })
    })
    .collect();
  out.sort_by(|a, b| a.name.cmp(&b.name));
  out
}

fn editions_dir(root: &Path) -> PathBuf {
  root.join("editions")
}

/// Trims, checks and de-duplicates an edition before it is written.
fn clean(mut e: Edition, base: &BaseApp) -> Result<Edition, CoreError> {
  e.id = e.id.trim().to_string();
  e.name = e.name.trim().to_string();
  e.version = e.version.trim().to_string();
  e.product_name = e.product_name.trim().to_string();
  e.identifier = e.identifier.trim().to_string();
  e.update_dir = e.update_dir.trim().to_string();
  if !valid_id(&e.id) {
    return Err(invalid("Edition id must be lowercase letters, digits and dashes (e.g. \"wc\")."));
  }
  if e.name.is_empty() {
    return Err(invalid("Give the edition a name."));
  }
  if !valid_semver(&e.version) {
    return Err(invalid("Version must be major.minor.bugfix, e.g. 1.0.0."));
  }
  if e.product_name.is_empty() || e.product_name.chars().any(|c| "\\/:*?\"<>|".contains(c)) {
    return Err(invalid("Product name is required and can't contain \\ / : * ? \" < > |."));
  }
  if e.product_name.eq_ignore_ascii_case(&base.product_name) {
    return Err(invalid(format!("Product name must differ from the full app's (\"{}\").", base.product_name)));
  }
  let id_ok = e.identifier.contains('.')
    && !e.identifier.starts_with('.')
    && !e.identifier.ends_with('.')
    && e.identifier.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
  if !id_ok {
    return Err(invalid("Identifier must look like com.singl.wc (letters, digits, dots, dashes)."));
  }
  if e.identifier == base.identifier {
    return Err(invalid(format!(
      "Identifier must differ from the full app's ({}), or installing this edition would replace it.",
      base.identifier
    )));
  }
  let mut modules: Vec<String> = Vec::new();
  let module_ok = |m: &str| {
    m.starts_with('/') || m.strip_prefix("mcp:").is_some_and(|n| n.ends_with("-mcp") && valid_id(n))
  };
  for m in e.modules.iter().map(|m| m.trim()).filter(|m| module_ok(m)) {
    if !modules.iter().any(|x| x == m) {
      modules.push(m.to_string());
    }
  }
  if modules.is_empty() {
    return Err(invalid("Select at least one module."));
  }
  e.modules = modules;
  e.seen.sort();
  e.seen.dedup();
  Ok(e)
}

/// The singl checkout this app runs from (a dev build lives in
/// src-tauri/target/<profile>), or `None` for an installed copy.
#[tauri::command]
pub fn editions_root_detect() -> Option<String> {
  let from_exe = std::env::current_exe().ok();
  let from_cwd = std::env::current_dir().ok();
  [from_exe, from_cwd]
    .into_iter()
    .flatten()
    .find_map(|start| start.ancestors().find(|p| is_checkout(p)).map(Path::to_path_buf))
    .map(|p| p.display().to_string())
}

#[tauri::command]
pub fn editions_list(root: String) -> IpcResult<EditionsInfo> {
  let root = checkout(&root)?;
  let base = base_app(&root)?;
  let mut editions = Vec::new();
  let mut problems = Vec::new();
  if let Ok(entries) = std::fs::read_dir(editions_dir(&root)) {
    let mut paths: Vec<PathBuf> =
      entries.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect();
    paths.sort();
    for path in paths {
      let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
      match std::fs::read_to_string(&path).map_err(|e| e.to_string()).and_then(|t| serde_json::from_str::<Edition>(&t).map_err(|e| e.to_string())) {
        Ok(e) if format!("{}.json", e.id) == name => editions.push(e),
        Ok(e) => problems.push(format!("{name}: its id is \"{}\"; the file must be named {}.json", e.id, e.id)),
        Err(err) => problems.push(format!("{name}: {err}")),
      }
    }
  }
  Ok(EditionsInfo { mcp_servers: mcp_binaries(&root), root: root.display().to_string(), base, editions, problems })
}

/// Writes editions/<id>.json. `previous_id` renames: the old file goes.
#[tauri::command]
pub fn editions_save(root: String, edition: Edition, previous_id: Option<String>) -> IpcResult<Edition> {
  let root = checkout(&root)?;
  let edition = clean(edition, &base_app(&root)?)?;
  let dir = editions_dir(&root);
  std::fs::create_dir_all(&dir)?;
  let path = dir.join(format!("{}.json", edition.id));
  let renamed = previous_id.as_deref().map(str::trim).filter(|p| !p.is_empty() && *p != edition.id);
  if previous_id.is_none() || renamed.is_some() {
    if path.exists() {
      return Err(invalid(format!("An edition with id \"{}\" already exists.", edition.id)).into());
    }
  }
  let text = serde_json::to_string_pretty(&edition).map_err(|e| invalid(e.to_string()))? + "\n";
  std::fs::write(&path, text)?;
  if let Some(old) = renamed.filter(|o| valid_id(o)) {
    let _ = std::fs::remove_file(dir.join(format!("{old}.json")));
  }
  Ok(edition)
}

#[tauri::command]
pub fn editions_delete(root: String, id: String) -> IpcResult<()> {
  let root = checkout(&root)?;
  if !valid_id(&id) {
    return Err(invalid("Bad edition id.").into());
  }
  let path = editions_dir(&root).join(format!("{id}.json"));
  if path.exists() {
    std::fs::remove_file(path)?;
  }
  Ok(())
}

fn kill_tree(pid: u32) {
  let mut cmd = Command::new("taskkill");
  cmd.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
  #[cfg(windows)]
  cmd.creation_flags(CREATE_NO_WINDOW);
  let _ = cmd.status();
}

fn pump(reader: impl Read + Send + 'static, on_event: Channel<JobEvent>) -> std::thread::JoinHandle<()> {
  std::thread::spawn(move || {
    for chunk in BufReader::new(reader).split(b'\n').map_while(Result::ok) {
      let line = String::from_utf8_lossy(&chunk).trim_end_matches('\r').to_string();
      remember(&line);
      let _ = on_event.send(JobEvent::Log { line });
    }
  })
}

struct BuildingFlag;
impl Drop for BuildingFlag {
  fn drop(&mut self) {
    *CURRENT.lock().unwrap_or_else(|e| e.into_inner()) = None;
    BUILDING.store(false, Ordering::SeqCst);
  }
}

/// Runs `pnpm release` in `root` for `edition` (`None` = the full app),
/// streaming its output. Cancel with `job_cancel(job_id)`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn editions_build(
  state: State<'_, AppState>,
  root: String,
  edition: Option<String>,
  bump: Option<String>,
  notes: String,
  debug: bool,
  publish: bool,
  job_id: String,
  on_event: Channel<JobEvent>,
) -> IpcResult<()> {
  let root = checkout(&root)?;
  let mut args: Vec<String> = vec!["/C".into(), "pnpm".into(), "release".into(), "--".into()];
  if let Some(id) = edition.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
    if !valid_id(id) || !editions_dir(&root).join(format!("{id}.json")).is_file() {
      return Err(invalid(format!("No edition \"{id}\" to build.")).into());
    }
    args.extend(["--edition".into(), id.to_string()]);
  }
  match bump.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
    None => {}
    Some(b @ ("major" | "minor" | "bugfix")) => args.extend(["--bump".into(), b.to_string()]),
    Some(other) => return Err(invalid(format!("Unknown version bump \"{other}\".")).into()),
  }
  if debug {
    args.push("--debug".into());
  }
  if !publish {
    args.push("--no-publish".into());
  }

  if BUILDING.swap(true, Ordering::SeqCst) {
    return Err(invalid("A build is already running.").into());
  }
  let _flag = BuildingFlag;
  *CURRENT.lock().unwrap_or_else(|e| e.into_inner()) = Some(CurrentBuild { job_id: job_id.clone(), log: Vec::new() });
  let job = state.jobs.start_with_id(job_id);

  let mut cmd = Command::new("cmd");
  cmd
    .args(&args)
    .current_dir(&root)
    // Notes go through the environment so cmd.exe never has to quote them.
    .env("SINGL_RELEASE_NOTES", notes.trim())
    .env("CARGO_TERM_COLOR", "never")
    .env("CARGO_TERM_PROGRESS_WHEN", "never")
    .env("NO_COLOR", "1")
    .env("FORCE_COLOR", "0")
    .env_remove("SINGL_MODULES")
    .env_remove("SINGL_APP_IDENTIFIER")
    .env_remove("NEXT_PUBLIC_SINGL_MODULES")
    .env_remove("NEXT_PUBLIC_SINGL_EDITION")
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
  #[cfg(windows)]
  cmd.creation_flags(CREATE_NO_WINDOW);

  let shown: Vec<&str> = args.iter().skip(1).map(String::as_str).collect();
  let first = format!("> {}  (in {})", shown.join(" "), root.display());
  remember(&first);
  let _ = on_event.send(JobEvent::Log { line: first });

  let mut child = cmd.spawn().map_err(|e| invalid(format!("Could not start pnpm: {e}")))?;
  let pid = child.id();
  let out = child.stdout.take().map(|r| pump(r, on_event.clone()));
  let err = child.stderr.take().map(|r| pump(r, on_event.clone()));

  let token = job.token.clone();
  let killer = tauri::async_runtime::spawn(async move {
    token.cancelled().await;
    kill_tree(pid);
  });
  let status = tauri::async_runtime::spawn_blocking(move || {
    let status = child.wait();
    // Let the readers drain what the process printed last.
    for h in [out, err].into_iter().flatten() {
      let _ = h.join();
    }
    status
  })
  .await
  .map_err(|e| invalid(format!("build task failed: {e}")))??;
  killer.abort();

  if job.token.is_cancelled() {
    return Err(CoreError::Cancelled.into());
  }
  if !status.success() {
    return Err(invalid(format!("pnpm release failed (exit code {}).", status.code().unwrap_or(-1))).into());
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn base() -> BaseApp {
    BaseApp { product_name: "singl".into(), version: "1.3.4".into(), identifier: "com.singl.app".into() }
  }

  fn edition() -> Edition {
    Edition {
      id: "wc".into(),
      name: " Windchill ".into(),
      version: "1.0.0".into(),
      product_name: "Singl WC".into(),
      identifier: "com.singl.wc".into(),
      update_dir: String::new(),
      modules: vec!["/".into(), "/wc-api".into(), "/wc-api".into(), "bad".into(), "mcp:wc-mcp".into(), "mcp:../x".into()],
      seen: vec![],
    }
  }

  #[test]
  fn cleans_a_good_edition() {
    let e = clean(edition(), &base()).unwrap();
    assert_eq!(e.name, "Windchill");
    assert_eq!(e.modules, vec!["/", "/wc-api", "mcp:wc-mcp"]);
  }

  #[test]
  fn finds_the_mcp_binaries() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let found = mcp_binaries(root);
    let wc = found.iter().find(|b| b.name == "wc-mcp").expect("wc-mcp");
    assert_eq!(wc.id, "mcp:wc-mcp");
    assert!(wc.description.starts_with("Model Context Protocol server"), "{}", wc.description);
    assert!(!found.iter().any(|b| b.name == "singl-release"));
  }

  #[test]
  fn refuses_the_full_apps_identity() {
    let mut e = edition();
    e.identifier = "com.singl.app".into();
    assert!(clean(e, &base()).is_err());
    let mut e = edition();
    e.product_name = "SINGL".into();
    assert!(clean(e, &base()).is_err());
  }

  #[test]
  fn refuses_bad_fields() {
    let mut e = edition();
    e.id = "../x".into();
    assert!(clean(e, &base()).is_err());
    let mut e = edition();
    e.version = "1.0".into();
    assert!(clean(e, &base()).is_err());
    let mut e = edition();
    e.modules = vec![];
    assert!(clean(e, &base()).is_err());
  }
}

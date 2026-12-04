//! Azure DevOps wiki: a local mirror of every page, with drafts.
//!
//! `{workspace}/azure-wiki/drafts/{wiki}/` holds the pages in the same layout
//! as the wiki's git repository (`Parent.md`, `Parent/Child.md`, `.order`
//! files, `.attachments/`), so the hierarchy is exactly Azure's. Editing a
//! page (in the app or by the assistant) only changes its file there: that is
//! the draft. Publishing pushes one page to Azure DevOps with the version it
//! was based on (`If-Match`), so someone else's newer edit is never
//! overwritten without asking.
//!
//! `.singl/state.json` records each page's id, version and the hash of the
//! Azure copy; `.singl/base/` keeps that copy for diffs and discards.

pub mod client;
pub mod lint;
pub mod paths;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use tokio::sync::{Mutex, Semaphore};

use crate::repo::files::safe_join;
use crate::workspace::{PathKind, Workspace};
use crate::{CoreError, Result, db};
use client::{Client, RemotePage, WikiInfo};
use lint::Issue;

/// One wiki operation at a time: they all rewrite `state.json`.
static LOCK: Mutex<()> = Mutex::const_new(());
const META: &str = ".singl";
const ATTACHMENTS: &str = ".attachments";
const FETCH_CONCURRENCY: usize = 8;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
  #[serde(default)]
  info: Option<WikiInfo>,
  #[serde(default)]
  synced_at: Option<i64>,
  #[serde(default)]
  pages: Vec<PageState>,
  /// Images added locally, uploaded with the first publish that uses them.
  #[serde(default)]
  pending_attachments: Vec<String>,
  /// Attachments known to be in Azure (downloaded by a sync, uploaded, or checked).
  #[serde(default)]
  remote_attachments: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageState {
  path: String,
  /// `None` for a page that exists only as a local draft.
  #[serde(default)]
  id: Option<i64>,
  /// Relative to the mirror, `/`-separated: `Parent/Child.md`.
  file: String,
  /// The Azure version the base copy is (the page's ETag).
  #[serde(default)]
  etag: String,
  /// SHA-256 of the base copy; the draft is modified when its hash differs.
  #[serde(default)]
  base_hash: String,
  #[serde(default)]
  order: i64,
  /// Azure changed the page while a draft was open: publishing overwrites that change.
  #[serde(default)]
  conflict: bool,
}

/// A page in the tree.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageNode {
  pub path: String,
  pub title: String,
  pub id: Option<i64>,
  pub order: i64,
  /// `clean`, `modified`, `new` or `conflict`.
  pub status: &'static str,
  pub children: Vec<PageNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeView {
  pub wiki_url: String,
  pub wiki_name: String,
  /// The mirror folder.
  pub folder: String,
  pub synced_at: Option<i64>,
  pub pages: Vec<PageNode>,
  /// Pages with unpublished changes, in path order.
  pub changed: Vec<ChangedPage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedPage {
  pub path: String,
  pub status: &'static str,
}

/// One page's draft next to its Azure copy.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageView {
  pub path: String,
  pub title: String,
  pub id: Option<i64>,
  pub status: &'static str,
  /// The draft (what is in the local file).
  pub content: String,
  /// What Azure DevOps has; `None` for a page never published.
  pub published: Option<String>,
  pub issues: Vec<Issue>,
  pub web_url: Option<String>,
  pub file: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
  pub pages: usize,
  pub updated: usize,
  /// Drafts kept because they have unpublished changes.
  pub drafts_kept: usize,
  /// Drafts of pages Azure changed meanwhile.
  pub conflicts: Vec<String>,
  /// Drafts whose page was deleted in Azure; they stay as new pages.
  pub orphaned: Vec<String>,
  pub removed: usize,
  pub attachments: usize,
  pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
  pub phase: &'static str,
  pub done: usize,
  pub total: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishResult {
  pub path: String,
  pub id: Option<i64>,
  pub created: bool,
  pub warnings: Vec<Issue>,
  pub web_url: Option<String>,
  /// Images uploaded with this publish.
  pub attachments: Vec<String>,
  /// Images the page links, all confirmed in Azure DevOps.
  pub images: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
  pub folder: String,
  pub pages: usize,
  pub attachments: usize,
  pub sync: SyncReport,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
  pub path: String,
  pub status: &'static str,
  pub lines: Vec<(usize, String)>,
}

pub struct Wiki {
  pool: SqlitePool,
  url: String,
  target: paths::WikiTarget,
  /// The mirror: `{workspace}/azure-wiki/drafts/{wiki}`.
  dir: PathBuf,
  /// `{workspace}/azure-wiki`.
  home: PathBuf,
}

fn hash(s: &str) -> String {
  hex::encode(Sha256::digest(s.as_bytes()))
}

fn norm_text(s: &str) -> String {
  s.strip_prefix('\u{feff}').unwrap_or(s).replace("\r\n", "\n")
}

fn join_err(e: impl std::fmt::Display) -> CoreError {
  CoreError::Io(std::io::Error::other(e.to_string()))
}

/// A folder name for the wiki.
fn slug(name: &str) -> String {
  let s: String = name
    .chars()
    .map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '-' })
    .collect();
  let s = s.trim_matches(['.', '-']).to_string();
  if s.is_empty() { "wiki".into() } else { s }
}

impl Wiki {
  /// The wiki set in Settings, mirrored under the workspace folder.
  pub async fn open(pool: &SqlitePool, ws: &Workspace) -> Result<Self> {
    let home = ws
      .resolve(PathKind::Wiki)
      .ok_or_else(|| CoreError::Invalid("No workspace folder is set. Choose one in Settings; wiki drafts are kept there.".into()))?;
    let url = db::settings::azure_wiki_url(pool)
      .await?
      .ok_or_else(|| CoreError::Invalid("No Azure DevOps wiki URL is set. Add it in Settings → Azure DevOps Wiki.".into()))?;
    let target = paths::parse_url(&url)?;
    let dir = home.join("drafts").join(slug(&target.wiki));
    Ok(Self { pool: pool.clone(), url, target, dir, home })
  }

  pub fn folder(&self) -> &Path {
    &self.dir
  }

  // ---- state and files ----------------------------------------------------------

  fn state_path(&self) -> PathBuf {
    self.dir.join(META).join("state.json")
  }

  fn load(&self) -> Result<State> {
    match std::fs::read_to_string(self.state_path()) {
      Ok(text) => serde_json::from_str(&text).map_err(|e| CoreError::Invalid(format!("Wiki state is unreadable ({e}). Sync again."))),
      Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
      Err(e) => Err(e.into()),
    }
  }

  fn save_state(&self, state: &State) -> Result<()> {
    let path = self.state_path();
    std::fs::create_dir_all(path.parent().unwrap_or(&self.dir))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(state).map_err(join_err)?)?;
    std::fs::rename(tmp, path)?;
    Ok(())
  }

  fn work(&self, file: &str) -> Result<PathBuf> {
    safe_join(&self.dir, file)
  }

  fn base(&self, file: &str) -> Result<PathBuf> {
    safe_join(&self.dir.join(META).join("base"), file)
  }

  fn read_work(&self, file: &str) -> Result<Option<String>> {
    read_opt(&self.work(file)?)
  }

  fn read_base(&self, file: &str) -> Result<Option<String>> {
    read_opt(&self.base(file)?)
  }

  fn status(&self, p: &PageState) -> &'static str {
    if p.id.is_none() {
      return "new";
    }
    let draft = self.read_work(&p.file).ok().flatten().unwrap_or_default();
    if hash(&draft) == p.base_hash {
      "clean"
    } else if p.conflict {
      "conflict"
    } else {
      "modified"
    }
  }

  fn page_url(&self, p: &PageState) -> Option<String> {
    let wiki = format!("{}/_wiki/wikis/{}", self.target.prefix, self.target.wiki);
    match p.id {
      Some(id) if id > 0 => Some(format!("{wiki}/{id}/{}", paths::file_stem(paths::title(&p.path)))),
      Some(_) => Some(format!("{wiki}?pagePath={}", query_encode(&p.path))),
      None => None,
    }
  }

  /// Opens `url` in the default browser; only addresses on this wiki's Azure DevOps server.
  pub fn open_in_browser(&self, url: &str) -> Result<()> {
    let host = |u: &str| u.split_once("://").map(|(_, r)| r.split('/').next().unwrap_or("").to_ascii_lowercase());
    if !(url.starts_with("https://") || url.starts_with("http://")) || host(url) != host(&self.target.prefix) {
      return Err(CoreError::Invalid("Only links to the wiki's Azure DevOps server can be opened.".into()));
    }
    #[cfg(windows)]
    let mut cmd = {
      // url.dll takes the URL as one argument, so `&` in it needs no shell quoting.
      let mut c = std::process::Command::new("rundll32");
      c.args(["url.dll,FileProtocolHandler", url]);
      c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
      let mut c = std::process::Command::new("open");
      c.arg(url);
      c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
      let mut c = std::process::Command::new("xdg-open");
      c.arg(url);
      c
    };
    cmd.spawn()?;
    Ok(())
  }

  /// The file Azure keeps a page in, relative to the mirror.
  fn file_of(info: &WikiInfo, r: &RemotePage) -> String {
    let mapped = info.mapped_path.trim_matches('/');
    if let Some(git) = r.git_item_path.as_deref().filter(|g| g.ends_with(".md")) {
      let git = git.trim_start_matches('/');
      let rel = if mapped.is_empty() { git } else { git.strip_prefix(mapped).map(|r| r.trim_start_matches('/')).unwrap_or(git) };
      if !rel.is_empty() && safe_join(Path::new("x"), rel).is_ok() {
        return rel.to_string();
      }
    }
    paths::file_for(&r.path)
  }

  /// Where a page at `path` goes, under its parent's folder.
  fn file_under(state: &State, path: &str) -> String {
    let parent = paths::parent(path);
    let stem = paths::file_stem(paths::title(path));
    if parent == "/" {
      return format!("{stem}.md");
    }
    match state.pages.iter().find(|p| p.path == parent) {
      Some(pp) => format!("{}/{stem}.md", paths::children_dir(&pp.file)),
      None => paths::file_for(path),
    }
  }

  fn find<'a>(state: &'a State, path: &str) -> Result<&'a PageState> {
    let path = paths::normalize(path);
    state
      .pages
      .iter()
      .find(|p| p.path == path || p.path.eq_ignore_ascii_case(&path))
      .ok_or_else(|| CoreError::NotFound(format!("No wiki page \"{path}\". Sync the wiki, or check the path in the tree.")))
  }

  // ---- reading --------------------------------------------------------------------

  pub async fn tree(&self) -> Result<TreeView> {
    let state = self.load()?;
    let mut changed = Vec::new();
    let mut flat: Vec<(PageState, &'static str)> = Vec::new();
    for p in &state.pages {
      let st = self.status(p);
      if st != "clean" {
        changed.push(ChangedPage { path: p.path.clone(), status: st });
      }
      flat.push((p.clone(), st));
    }
    changed.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(TreeView {
      wiki_url: self.url.clone(),
      wiki_name: state.info.as_ref().map(|i| i.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| self.target.wiki.clone()),
      folder: self.dir.display().to_string(),
      synced_at: state.synced_at,
      pages: build_tree(&flat, "/"),
      changed,
    })
  }

  pub async fn page(&self, path: &str) -> Result<PageView> {
    let state = self.load()?;
    let p = Self::find(&state, path)?;
    let content = self.read_work(&p.file)?.unwrap_or_default();
    let published = if p.id.is_some() { self.read_base(&p.file)? } else { None };
    let issues = self.check_with(&state, &content);
    Ok(PageView {
      path: p.path.clone(),
      title: paths::title(&p.path).to_string(),
      id: p.id,
      status: self.status(p),
      issues,
      content,
      published,
      web_url: self.page_url(p),
      file: p.file.clone(),
    })
  }

  /// The markdown checks plus images: a linked image that is neither in the
  /// local `.attachments/` nor known to be in Azure is flagged.
  pub fn check(&self, content: &str) -> Result<Vec<Issue>> {
    Ok(self.check_with(&self.load()?, content))
  }

  fn check_with(&self, state: &State, content: &str) -> Vec<Issue> {
    let mut issues = lint::check(content);
    let att_dir = self.dir.join(ATTACHMENTS);
    for name in attachment_refs(content) {
      let local = safe_join(&att_dir, &name).map(|l| l.is_file()).unwrap_or(false);
      if local || state.remote_attachments.contains(&name) {
        continue;
      }
      let encoded = name.replace(' ', "%20");
      let line = content
        .lines()
        .position(|l| l.contains(&format!(".attachments/{name}")) || l.contains(&format!(".attachments/{encoded}")))
        .map(|i| i + 1)
        .unwrap_or(1);
      issues.push(Issue {
        line,
        severity: "warning",
        message: format!("Image not found: {name} is not in the local .attachments folder. Publishing stops unless Azure already has it."),
      });
    }
    issues.sort_by_key(|i| i.line);
    issues
  }

  /// Case-insensitive search of page titles and drafts.
  pub async fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
    let state = self.load()?;
    let q = query.to_lowercase();
    let mut hits = Vec::new();
    for p in &state.pages {
      let content = self.read_work(&p.file)?.unwrap_or_default();
      let lines: Vec<(usize, String)> = content
        .lines()
        .enumerate()
        .filter(|(_, l)| l.to_lowercase().contains(&q))
        .take(5)
        .map(|(i, l)| (i + 1, l.chars().take(240).collect()))
        .collect();
      if !lines.is_empty() || p.path.to_lowercase().contains(&q) {
        hits.push(SearchHit { path: p.path.clone(), status: self.status(p), lines });
        if hits.len() >= limit {
          break;
        }
      }
    }
    Ok(hits)
  }

  // ---- drafts -----------------------------------------------------------------------

  /// Replaces a page's draft.
  pub async fn save(&self, path: &str, content: &str) -> Result<PageView> {
    {
      let _g = LOCK.lock().await;
      let state = self.load()?;
      let p = Self::find(&state, path)?;
      write_file(&self.work(&p.file)?, &norm_text(content))?;
    }
    self.page(path).await
  }

  /// Puts the Azure copy back (a new page's draft is deleted instead, with its sub-pages).
  pub async fn discard(&self, path: &str) -> Result<()> {
    let _g = LOCK.lock().await;
    let mut state = self.load()?;
    let p = Self::find(&state, path)?.clone();
    match p.id {
      Some(_) => {
        let base = self.read_base(&p.file)?.unwrap_or_default();
        write_file(&self.work(&p.file)?, &base)?;
        if let Some(e) = state.pages.iter_mut().find(|x| x.path == p.path) {
          e.conflict = false;
        }
      }
      None => {
        if state.pages.iter().any(|x| x.path != p.path && paths::is_within(&x.path, &p.path) && x.id.is_some()) {
          return Err(CoreError::Invalid("This page has published sub-pages; delete it instead.".into()));
        }
        let gone: Vec<PageState> = state.pages.iter().filter(|x| paths::is_within(&x.path, &p.path)).cloned().collect();
        for g in &gone {
          remove_file(&self.work(&g.file)?)?;
        }
        state.pages.retain(|x| !paths::is_within(&x.path, &p.path));
      }
    }
    self.save_state(&state)?;
    prune_dirs(&self.dir);
    Ok(())
  }

  /// A new page as a local draft (published with [`Wiki::publish`]).
  pub async fn create(&self, parent: &str, title: &str, content: &str) -> Result<PageView> {
    let path;
    {
      let _g = LOCK.lock().await;
      let mut state = self.load()?;
      paths::check_title(title)?;
      let parent = paths::normalize(parent);
      if parent != "/" {
        Self::find(&state, &parent)?;
      }
      path = paths::join(&parent, title);
      if state.pages.iter().any(|p| p.path.eq_ignore_ascii_case(&path)) {
        return Err(CoreError::Invalid(format!("A page \"{path}\" already exists.")));
      }
      let file = Self::file_under(&state, &path);
      if self.work(&file)?.exists() {
        return Err(CoreError::Invalid(format!("A file for \"{path}\" already exists in the mirror ({file}).")));
      }
      let order = state.pages.iter().filter(|p| paths::parent(&p.path) == parent).map(|p| p.order + 1).max().unwrap_or(0);
      write_file(&self.work(&file)?, &norm_text(content))?;
      state.pages.push(PageState { path: path.clone(), id: None, file, order, ..Default::default() });
      state.pages.sort_by(|a, b| a.path.cmp(&b.path));
      self.save_state(&state)?;
    }
    self.page(&path).await
  }

  /// Copies an image into `.attachments/` (a unique name) for a draft to use;
  /// it is uploaded by the publish that first references it. Returns its wiki path.
  pub async fn add_attachment(&self, name: &str, bytes: &[u8]) -> Result<String> {
    let _g = LOCK.lock().await;
    let mut state = self.load()?;
    let clean: String = name
      .chars()
      .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '-' })
      .collect();
    let (stem, ext) = match clean.rsplit_once('.') {
      Some((s, e)) => (s.to_string(), format!(".{e}")),
      None => (clean.clone(), String::new()),
    };
    let unique = format!("{}-{}{ext}", if stem.is_empty() { "image" } else { &stem }, &uuid::Uuid::new_v4().simple().to_string()[..8]);
    write_bytes(&self.dir.join(ATTACHMENTS).join(&unique), bytes)?;
    state.pending_attachments.push(unique.clone());
    self.save_state(&state)?;
    Ok(format!("/{ATTACHMENTS}/{unique}"))
  }

  /// An attachment's bytes: from the mirror, else downloaded (and kept).
  pub async fn attachment(&self, name: &str) -> Result<Vec<u8>> {
    let name = paths::decode(name.trim_start_matches('/').trim_start_matches(".attachments/"));
    let local = safe_join(&self.dir.join(ATTACHMENTS), &name)?;
    if let Ok(bytes) = std::fs::read(&local) {
      return Ok(bytes);
    }
    let mut client = Client::connect(&self.pool).await?;
    client.info().await?;
    let bytes = client.download_attachment(&name).await?;
    write_bytes(&local, &bytes)?;
    Ok(bytes)
  }

  // ---- Azure ----------------------------------------------------------------------------

  /// Pulls every page. Drafts with changes are kept (and flagged when Azure
  /// changed the page meanwhile); every other file is replaced by Azure's copy.
  pub async fn sync(&self, progress: &(dyn Fn(SyncProgress) + Send + Sync)) -> Result<SyncReport> {
    let _g = LOCK.lock().await;
    self.sync_locked(progress).await
  }

  async fn sync_locked(&self, progress: &(dyn Fn(SyncProgress) + Send + Sync)) -> Result<SyncReport> {
    let mut client = Client::connect(&self.pool).await?;
    progress(SyncProgress { phase: "tree", done: 0, total: 0 });
    let info = client.info().await?;
    let tree = client.tree().await?;
    let mut remote = Vec::new();
    flatten(&tree, &mut remote);
    let total = remote.len();
    progress(SyncProgress { phase: "pages", done: 0, total });

    // Every page's content first, so a failed download changes nothing locally.
    let client = Arc::new(client);
    let sem = Arc::new(Semaphore::new(FETCH_CONCURRENCY));
    let mut set = tokio::task::JoinSet::new();
    for (i, r) in remote.iter().enumerate() {
      let (c, sem, id, path) = (client.clone(), sem.clone(), r.id, r.path.clone());
      set.spawn(async move {
        let _permit = sem.acquire_owned().await;
        // The full tree leaves some pages' ids out (0); their path finds them.
        (i, if id > 0 { c.page(id).await } else { c.page_by_path(&path).await })
      });
    }
    let mut contents: Vec<(String, String)> = vec![(String::new(), String::new()); total];
    let mut done = 0;
    while let Some(joined) = set.join_next().await {
      let (i, res) = joined.map_err(join_err)?;
      let (page, etag) = res.map_err(|e| CoreError::Invalid(format!("Downloading \"{}\": {e}", remote[i].path)))?;
      if remote[i].id <= 0 {
        remote[i].id = page.id;
      }
      contents[i] = (norm_text(&page.content.unwrap_or_default()), etag);
      done += 1;
      if done % 10 == 0 || done == total {
        progress(SyncProgress { phase: "pages", done, total });
      }
    }

    let old = self.load()?;
    let mut by_id: HashMap<i64, PageState> = old.pages.iter().filter_map(|p| p.id.map(|id| (id, p.clone()))).collect();
    let local_new: Vec<PageState> = old.pages.iter().filter(|p| p.id.is_none()).cloned().collect();
    let mut report = SyncReport { pages: total, ..Default::default() };
    let mut pages = Vec::new();
    let mut work_writes: Vec<(String, String)> = Vec::new();
    let mut base_writes: Vec<(String, String)> = Vec::new();
    let mut removals: HashSet<String> = HashSet::new();

    for (r, (content, etag)) in remote.iter().zip(contents) {
      let file = Self::file_of(&info, r);
      let prev = by_id.remove(&r.id);
      let modified = prev.as_ref().is_some_and(|p| self.status(p) != "clean");
      if let (Some(prev), true) = (&prev, modified) {
        let draft = self.read_work(&prev.file)?.unwrap_or_default();
        if prev.file != file {
          removals.insert(prev.file.clone());
          work_writes.push((file.clone(), draft.clone()));
        }
        let conflict = prev.conflict || (prev.etag != etag && hash(&draft) != hash(&content));
        if conflict {
          report.conflicts.push(r.path.clone());
        }
        report.drafts_kept += 1;
        base_writes.push((file.clone(), content.clone()));
        pages.push(PageState { path: r.path.clone(), id: Some(r.id), file, etag, base_hash: hash(&content), order: r.order.unwrap_or(0), conflict });
      } else {
        if let Some(prev) = &prev {
          if prev.file != file {
            removals.insert(prev.file.clone());
          }
          if prev.etag != etag {
            report.updated += 1;
          }
        } else {
          report.updated += 1;
        }
        work_writes.push((file.clone(), content.clone()));
        base_writes.push((file.clone(), content.clone()));
        pages.push(PageState { path: r.path.clone(), id: Some(r.id), file, etag, base_hash: hash(&content), order: r.order.unwrap_or(0), conflict: false });
      }
    }
    // Pages deleted in Azure: drop clean copies, keep drafts as new pages.
    for (_, p) in by_id {
      if self.status(&p) == "clean" {
        removals.insert(p.file.clone());
        report.removed += 1;
      } else {
        report.orphaned.push(p.path.clone());
        let base = self.base(&p.file)?;
        remove_file(&base)?;
        pages.push(PageState { id: None, etag: String::new(), base_hash: String::new(), conflict: false, ..p });
      }
    }
    pages.extend(local_new);

    let keep: HashSet<&String> = pages.iter().map(|p| &p.file).collect();
    for f in &removals {
      if !keep.contains(f) {
        remove_file(&self.work(f)?)?;
        remove_file(&self.base(f)?)?;
      }
    }
    for (f, c) in &work_writes {
      write_file(&self.work(f)?, c)?;
    }
    for (f, c) in &base_writes {
      write_file(&self.base(f)?, c)?;
    }
    pages.sort_by(|a, b| a.path.cmp(&b.path));
    let mut state = State {
      info: Some(info),
      synced_at: Some(db::now()),
      pages,
      pending_attachments: old.pending_attachments,
      remote_attachments: old.remote_attachments,
    };
    self.write_orders(&state)?;

    // Attachments the pages use.
    progress(SyncProgress { phase: "attachments", done: 0, total: 0 });
    let mut names: Vec<String> = Vec::new();
    for p in &state.pages {
      let text = self.read_work(&p.file)?.unwrap_or_default();
      for n in attachment_refs(&text) {
        if !names.contains(&n) {
          names.push(n);
        }
      }
    }
    let att_dir = self.dir.join(ATTACHMENTS);
    let missing: Vec<String> = names.into_iter().filter(|n| safe_join(&att_dir, n).map(|p| !p.exists()).unwrap_or(false)).collect();
    let att_total = missing.len();
    for (i, n) in missing.iter().enumerate() {
      match client.download_attachment(n).await {
        Ok(bytes) => {
          write_bytes(&safe_join(&att_dir, n)?, &bytes)?;
          report.attachments += 1;
          if !state.remote_attachments.contains(n) {
            state.remote_attachments.push(n.clone());
          }
        }
        Err(e) => report.warnings.push(format!("Attachment {n}: {e}")),
      }
      progress(SyncProgress { phase: "attachments", done: i + 1, total: att_total });
    }
    state.pending_attachments.retain(|n| att_dir.join(n).exists());
    self.save_state(&state)?;
    prune_dirs(&self.dir);
    Ok(report)
  }

  /// `.order` files as Azure keeps them: each folder lists its pages in order.
  fn write_orders(&self, state: &State) -> Result<()> {
    for entry in walkdir::WalkDir::new(&self.dir).into_iter().filter_map(|e| e.ok()) {
      if entry.file_type().is_file() && entry.file_name() == ".order" && !entry.path().starts_with(self.dir.join(META)) {
        let _ = std::fs::remove_file(entry.path());
      }
    }
    let mut folders: BTreeMap<String, Vec<(i64, String, String)>> = BTreeMap::new();
    for p in &state.pages {
      let file = p.file.strip_suffix(".md").unwrap_or(&p.file);
      let (dir, stem) = match file.rsplit_once('/') {
        Some((d, s)) => (d.to_string(), s.to_string()),
        None => (String::new(), file.to_string()),
      };
      folders.entry(dir).or_default().push((p.order, p.path.clone(), stem));
    }
    for (dir, mut items) in folders {
      items.sort();
      let text = items.into_iter().map(|(_, _, s)| s).collect::<Vec<_>>().join("\n");
      let path = if dir.is_empty() { self.dir.join(".order") } else { safe_join(&self.dir, &dir)?.join(".order") };
      write_file(&path, &text)?;
    }
    Ok(())
  }

  /// Pushes one page's draft to Azure DevOps. A page Azure changed since the
  /// last sync needs `force` (it overwrites that change); errors in the
  /// markdown (an unclosed block) stop it.
  pub async fn publish(&self, path: &str, force: bool, comment: &str) -> Result<PublishResult> {
    let _g = LOCK.lock().await;
    let mut client = Client::connect(&self.pool).await?;
    client.info().await?;
    self.publish_locked(&client, path, force, comment).await
  }

  /// Every page with unpublished changes, parents first. Stops at the first failure.
  pub async fn publish_all(&self, force: bool, comment: &str) -> Result<Vec<PublishResult>> {
    let _g = LOCK.lock().await;
    let mut client = Client::connect(&self.pool).await?;
    client.info().await?;
    let state = self.load()?;
    let mut todo: Vec<String> = state.pages.iter().filter(|p| self.status(p) != "clean").map(|p| p.path.clone()).collect();
    todo.sort_by_key(|p| paths::segments(p).len());
    let mut out = Vec::new();
    for path in todo {
      let state = self.load()?;
      if Self::find(&state, &path).map(|p| self.status(p) == "clean").unwrap_or(true) {
        continue;
      }
      out.push(self.publish_locked(&client, &path, force, comment).await?);
    }
    Ok(out)
  }

  fn publish_locked<'a>(
    &'a self,
    client: &'a Client,
    path: &'a str,
    force: bool,
    comment: &'a str,
  ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<PublishResult>> + Send + 'a>> {
    Box::pin(async move {
      let mut state = self.load()?;
      let p = Self::find(&state, path)?.clone();
      let status = self.status(&p);
      if status == "conflict" && !force {
        return Err(CoreError::Invalid(format!(
          "CONFLICT: \"{}\" changed in Azure DevOps after this draft was started. Review the differences; publish with force to overwrite Azure's version.",
          p.path
        )));
      }
      let content = self.read_work(&p.file)?.unwrap_or_default();
      let issues = lint::check(&content);
      if lint::has_errors(&issues) {
        let first = issues.iter().find(|i| i.severity == "error").map(|i| format!("line {}: {}", i.line, i.message)).unwrap_or_default();
        return Err(CoreError::Invalid(format!("\"{}\" has markdown Azure DevOps can't render ({first}). Fix it first.", p.path)));
      }
      // A new page's new parent goes first.
      let parent = paths::parent(&p.path);
      if p.id.is_none() && parent != "/" {
        let pp = Self::find(&state, &parent)?.clone();
        if pp.id.is_none() {
          self.publish_locked(client, &pp.path, force, comment).await?;
          state = self.load()?;
        }
      }
      // Every image the page links must be in Azure after this publish:
      // already there, or in the local `.attachments/` (added in the app or put
      // there some other way) and uploaded now. A link to a file that is in
      // neither place stops the publish, so no page goes up with broken images.
      let att_dir = self.dir.join(ATTACHMENTS);
      let refs = attachment_refs(&content);
      let mut to_upload: Vec<(String, PathBuf)> = Vec::new();
      let mut missing: Vec<String> = Vec::new();
      for name in &refs {
        let local = safe_join(&att_dir, name).ok().filter(|l| l.is_file());
        let pending = state.pending_attachments.contains(name);
        let known = state.remote_attachments.contains(name);
        match local {
          Some(l) if pending => to_upload.push((name.clone(), l)),
          _ if known => {}
          Some(l) => {
            if client.attachment_exists(name).await? {
              state.remote_attachments.push(name.clone());
            } else {
              to_upload.push((name.clone(), l));
            }
          }
          None => {
            if client.attachment_exists(name).await? {
              state.remote_attachments.push(name.clone());
            } else {
              missing.push(name.clone());
            }
          }
        }
      }
      if !missing.is_empty() {
        self.save_state(&state)?;
        return Err(CoreError::Invalid(format!(
          "\"{}\" links {} image(s) that are neither in Azure DevOps nor in {}: {}. Put the files there or fix the links, then publish again. Nothing was published.",
          p.path,
          missing.len(),
          att_dir.display(),
          missing.join(", ")
        )));
      }
      let mut uploaded = Vec::new();
      for (name, local) in &to_upload {
        let bytes = std::fs::read(local)?;
        match client.upload_attachment(name, &bytes).await {
          Ok(_) => {}
          // Already there (uploaded before the state recorded it).
          Err(CoreError::Invalid(m)) if m.contains("409") || m.to_lowercase().contains("already exists") => {}
          Err(e) => {
            self.save_state(&state)?;
            return Err(CoreError::Invalid(format!("Uploading image {name}: {e}. Nothing was published.")));
          }
        }
        uploaded.push(name.clone());
      }
      // Check the uploads landed before the page goes up.
      let mut absent = Vec::new();
      for name in &uploaded {
        if !client.attachment_exists(name).await.unwrap_or(false) {
          absent.push(name.clone());
        }
      }
      if !absent.is_empty() {
        self.save_state(&state)?;
        return Err(CoreError::Invalid(format!(
          "Azure DevOps does not show these uploaded images: {}. The page was not published; try again.",
          absent.join(", ")
        )));
      }
      for name in &uploaded {
        state.pending_attachments.retain(|n| n != name);
        if !state.remote_attachments.contains(name) {
          state.remote_attachments.push(name.clone());
        }
      }
      let images = refs.len();
      self.save_state(&state)?;
      if status == "clean" {
        if uploaded.is_empty() {
          return Err(CoreError::Invalid(format!("\"{}\" has no unpublished changes, and Azure already has all its images.", p.path)));
        }
        return Ok(PublishResult {
          path: p.path.clone(),
          id: p.id,
          created: false,
          warnings: issues,
          web_url: self.page_url(&p),
          attachments: uploaded,
          images,
        });
      }

      let etag = if p.id.is_some() { Some(p.etag.as_str()) } else { None };
      let (page, new_etag) = client.put_page(&p.path, &content, etag, comment).await?;
      let new_etag = if new_etag.is_empty() { client.page_by_path(&p.path).await.map(|(_, e)| e).unwrap_or_default() } else { new_etag };
      write_file(&self.base(&p.file)?, &content)?;
      let mut state = self.load()?;
      let id = if page.id != 0 { Some(page.id) } else { p.id };
      if let Some(e) = state.pages.iter_mut().find(|x| x.path == p.path) {
        e.id = id;
        e.etag = new_etag;
        e.base_hash = hash(&content);
        e.conflict = false;
        if let Some(order) = page.order {
          e.order = order;
        }
      }
      self.save_state(&state)?;
      let entry = Self::find(&state, &p.path)?;
      Ok(PublishResult {
        path: p.path.clone(),
        id,
        created: p.id.is_none(),
        warnings: issues,
        web_url: self.page_url(entry),
        attachments: uploaded,
        images,
      })
    })
  }

  /// Moves or renames a page with its sub-pages: in Azure DevOps when it is
  /// published, and in the mirror.
  pub async fn move_page(&self, path: &str, new_parent: &str, new_title: &str, comment: &str) -> Result<String> {
    let _g = LOCK.lock().await;
    let mut state = self.load()?;
    let p = Self::find(&state, path)?.clone();
    paths::check_title(new_title)?;
    let new_parent = paths::normalize(new_parent);
    if paths::is_within(&new_parent, &p.path) {
      return Err(CoreError::Invalid("A page can't move under itself.".into()));
    }
    if new_parent != "/" {
      Self::find(&state, &new_parent)?;
    }
    let new_path = paths::join(&new_parent, new_title);
    if new_path == p.path {
      return Ok(new_path);
    }
    if state.pages.iter().any(|x| x.path.eq_ignore_ascii_case(&new_path) && !x.path.eq_ignore_ascii_case(&p.path)) {
      return Err(CoreError::Invalid(format!("A page \"{new_path}\" already exists.")));
    }
    let client = if p.id.is_some() {
      let mut c = Client::connect(&self.pool).await?;
      c.info().await?;
      c.move_page(&p.path, &new_path, None, comment).await?;
      Some(c)
    } else {
      None
    };

    // Re-home the subtree, parents first so children land in their new folders.
    let mut subtree: Vec<PageState> = state.pages.iter().filter(|x| paths::is_within(&x.path, &p.path)).cloned().collect();
    subtree.sort_by_key(|x| paths::segments(&x.path).len());
    let mut moved: Vec<(String, String, Option<String>, Option<String>)> = Vec::new();
    for old in &subtree {
      let rest = &old.path[p.path.len()..];
      let np = format!("{new_path}{rest}");
      let work = self.read_work(&old.file)?;
      let base = self.read_base(&old.file)?;
      remove_file(&self.work(&old.file)?)?;
      remove_file(&self.base(&old.file)?)?;
      if let Some(e) = state.pages.iter_mut().find(|x| x.path == old.path) {
        e.path = np.clone();
      }
      let file = Self::file_under(&state, &np);
      if let Some(e) = state.pages.iter_mut().find(|x| x.path == np) {
        e.file = file.clone();
      }
      moved.push((np, file, work, base));
    }
    for (_, file, work, base) in &moved {
      if let Some(w) = work {
        write_file(&self.work(file)?, w)?;
      }
      if let Some(b) = base {
        write_file(&self.base(file)?, b)?;
      }
    }
    // A move is a commit in the wiki repo, so published pages get new versions.
    if let Some(c) = &client {
      for e in state.pages.iter_mut().filter(|x| x.id.is_some() && paths::is_within(&x.path, &new_path)) {
        if let Ok((_, etag)) = c.page_by_path(&e.path).await {
          if !etag.is_empty() {
            e.etag = etag;
          }
        }
      }
    }
    state.pages.sort_by(|a, b| a.path.cmp(&b.path));
    self.write_orders(&state)?;
    self.save_state(&state)?;
    prune_dirs(&self.dir);
    Ok(new_path)
  }

  /// Deletes a page and its sub-pages, in Azure DevOps and in the mirror.
  pub async fn delete(&self, path: &str, comment: &str) -> Result<usize> {
    let _g = LOCK.lock().await;
    let mut state = self.load()?;
    let p = Self::find(&state, path)?.clone();
    let mut subtree: Vec<PageState> = state.pages.iter().filter(|x| paths::is_within(&x.path, &p.path)).cloned().collect();
    // Deepest first, so each delete is of a page without sub-pages.
    subtree.sort_by_key(|x| std::cmp::Reverse(paths::segments(&x.path).len()));
    if subtree.iter().any(|x| x.id.is_some()) {
      let mut c = Client::connect(&self.pool).await?;
      c.info().await?;
      for x in subtree.iter().filter(|x| x.id.is_some()) {
        match c.delete_page(&x.path, comment).await {
          Ok(()) | Err(CoreError::NotFound(_)) => {}
          Err(e) => return Err(e),
        }
      }
    }
    for x in &subtree {
      remove_file(&self.work(&x.file)?)?;
      remove_file(&self.base(&x.file)?)?;
    }
    state.pages.retain(|x| !paths::is_within(&x.path, &p.path));
    self.write_orders(&state)?;
    self.save_state(&state)?;
    prune_dirs(&self.dir);
    Ok(subtree.len())
  }

  /// Syncs, then copies every page in Azure's layout (with `.order` files and
  /// attachments) to `dest`, or `{workspace}/azure-wiki/export/{wiki}`.
  /// `drafts` exports the local drafts instead of Azure's copies.
  pub async fn export(&self, dest: Option<PathBuf>, drafts: bool, progress: &(dyn Fn(SyncProgress) + Send + Sync)) -> Result<ExportReport> {
    let _g = LOCK.lock().await;
    let sync = self.sync_locked(progress).await?;
    let dest = dest.unwrap_or_else(|| self.home.join("export").join(slug(&self.target.wiki)));
    if dest.starts_with(&self.dir) {
      return Err(CoreError::Invalid("Choose a folder outside the wiki's draft mirror.".into()));
    }
    std::fs::create_dir_all(&dest)?;
    let state = self.load()?;
    let mut pages = 0;
    for p in &state.pages {
      let content = if drafts || p.id.is_none() { self.read_work(&p.file)? } else { self.read_base(&p.file)? };
      if p.id.is_none() && !drafts {
        continue;
      }
      if let Some(c) = content {
        write_file(&safe_join(&dest, &p.file)?, &c)?;
        pages += 1;
      }
    }
    let exported: State = if drafts { state.clone() } else { State { pages: state.pages.iter().filter(|p| p.id.is_some()).cloned().collect(), ..state.clone() } };
    // `.order` files for the exported set.
    let tmp = Wiki { pool: self.pool.clone(), url: self.url.clone(), target: self.target.clone(), dir: dest.clone(), home: self.home.clone() };
    tmp.write_orders(&exported)?;
    let mut attachments = 0;
    let src = self.dir.join(ATTACHMENTS);
    if src.is_dir() {
      for entry in walkdir::WalkDir::new(&src).into_iter().filter_map(|e| e.ok()).filter(|e| e.file_type().is_file()) {
        let rel = entry.path().strip_prefix(&src).map_err(join_err)?;
        let name = rel.to_string_lossy().replace('\\', "/");
        if !drafts && state.pending_attachments.contains(&name) {
          continue;
        }
        let to = dest.join(ATTACHMENTS).join(rel);
        if let Some(parent) = to.parent() {
          std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(entry.path(), &to)?;
        attachments += 1;
      }
    }
    Ok(ExportReport { folder: dest.display().to_string(), pages, attachments, sync })
  }
}

fn flatten(page: &RemotePage, out: &mut Vec<RemotePage>) {
  if page.path != "/" && !page.path.is_empty() {
    out.push(RemotePage { sub_pages: Vec::new(), ..page.clone() });
  }
  for sp in &page.sub_pages {
    flatten(sp, out);
  }
}

fn build_tree(flat: &[(PageState, &'static str)], parent: &str) -> Vec<PageNode> {
  let mut kids: Vec<PageNode> = flat
    .iter()
    .filter(|(p, _)| paths::parent(&p.path) == parent)
    .map(|(p, st)| PageNode {
      path: p.path.clone(),
      title: paths::title(&p.path).to_string(),
      id: p.id,
      order: p.order,
      status: st,
      children: build_tree(flat, &p.path),
    })
    .collect();
  kids.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase())));
  kids
}

/// Attachment names a page uses: `![x](/.attachments/a.png =200x)`,
/// `![x](/.attachments/image (1).png)`, `<img src="/.attachments/a b.png">`,
/// `[f](<.attachments/a b.pdf>)` and API links (`…items?path=/.attachments/a.png&download=false`).
pub fn attachment_refs(md: &str) -> Vec<String> {
  const MARK: &str = ".attachments/";
  let mut out = Vec::new();
  let mut from = 0;
  while let Some(rel) = md[from..].find(MARK) {
    let at = from + rel;
    let start = at + MARK.len();
    // What opened the reference decides where it ends.
    let before = md[..at].trim_end_matches('/').chars().last().unwrap_or(' ');
    let after = &md[start..];
    let mut end = after.len();
    let mut depth = 0i32;
    for (i, c) in after.char_indices() {
      let stop = match before {
        '"' | '\'' => c == before || c == '\n',
        '<' => c == '>' || c == '\n',
        '=' => matches!(c, '&' | '#' | '"' | '\'' | ')' | '>' | ']') || c.is_whitespace(),
        '(' => {
          if c == '(' {
            depth += 1;
            false
          } else if c == ')' {
            depth -= 1;
            depth < 0
          } else if c == '\n' {
            true
          } else if c.is_whitespace() {
            // ` =400x` size or ` "title"` ends the address; other spaces are in the name.
            let next = after[i..].trim_start().chars().next().unwrap_or(')');
            matches!(next, '=' | '"' | '\'')
          } else {
            false
          }
        }
        _ => c.is_whitespace() || matches!(c, ')' | '"' | '\'' | '>' | ']' | '&'),
      };
      if stop || matches!(c, '?' | '#') {
        end = i;
        break;
      }
    }
    let name = paths::decode(after[..end].trim());
    if !name.is_empty() && !name.contains("..") && !name.contains('/') && !out.contains(&name) {
      out.push(name);
    }
    from = start + end;
  }
  out
}

/// Bytes as a `data:` URL, typed by the file name's extension.
pub fn data_url(name: &str, bytes: &[u8]) -> String {
  use base64::Engine;
  let ext = name.rsplit('.').next().unwrap_or_default().to_ascii_lowercase();
  let mime = match ext.as_str() {
    "png" => "image/png",
    "jpg" | "jpeg" => "image/jpeg",
    "gif" => "image/gif",
    "svg" => "image/svg+xml",
    "webp" => "image/webp",
    "bmp" => "image/bmp",
    "pdf" => "application/pdf",
    _ => "application/octet-stream",
  };
  format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Base64 (or a `data:` URL) to bytes.
pub fn decode_data(data: &str) -> Result<Vec<u8>> {
  use base64::Engine;
  let raw = data.split_once(',').map(|(_, b)| b).unwrap_or(data);
  base64::engine::general_purpose::STANDARD.decode(raw.trim()).map_err(|e| CoreError::Invalid(format!("Image data: {e}")))
}

fn query_encode(s: &str) -> String {
  s.bytes()
    .map(|b| match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => (b as char).to_string(),
      _ => format!("%{b:02X}"),
    })
    .collect()
}

fn read_opt(path: &Path) -> Result<Option<String>> {
  match std::fs::read_to_string(path) {
    Ok(t) => Ok(Some(norm_text(&t))),
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
    Err(e) => Err(e.into()),
  }
}

fn write_file(path: &Path, text: &str) -> Result<()> {
  write_bytes(path, text.as_bytes())
}

fn write_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
  if let Some(parent) = path.parent() {
    std::fs::create_dir_all(parent)?;
  }
  std::fs::write(path, bytes)?;
  Ok(())
}

fn remove_file(path: &Path) -> Result<()> {
  match std::fs::remove_file(path) {
    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
    _ => Ok(()),
  }
}

/// Removes empty folders left by moves and deletes.
fn prune_dirs(root: &Path) {
  for entry in walkdir::WalkDir::new(root).contents_first(true).into_iter().filter_map(|e| e.ok()) {
    if entry.file_type().is_dir() && entry.path() != root {
      let p = entry.path();
      let is_only_order = std::fs::read_dir(p)
        .map(|mut it| {
          let items: Vec<_> = it.by_ref().filter_map(|e| e.ok()).collect();
          items.is_empty() || (items.len() == 1 && items[0].file_name() == ".order")
        })
        .unwrap_or(false);
      if is_only_order {
        let _ = std::fs::remove_file(p.join(".order"));
        let _ = std::fs::remove_dir(p);
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn finds_attachment_references() {
    let md = "![a](/.attachments/one.png =200x) <img src=\"/.attachments/two%20b.jpg\"> [f](.attachments/doc.pdf)";
    assert_eq!(attachment_refs(md), vec!["one.png", "two b.jpg", "doc.pdf"]);
    let md = "![x](/.attachments/image (1).png) <img src=\"/.attachments/a b.png\" width=3> [d](</.attachments/c d.pdf>)               ![y](https://dev.azure.com/o/p/_apis/git/repositories/r/items?path=/.attachments/image-e5.png&download=false&resolveLfs=true)               ![t](/.attachments/t.png \"Title\")";
    assert_eq!(attachment_refs(md), vec!["image (1).png", "a b.png", "c d.pdf", "image-e5.png", "t.png"]);
  }

  #[test]
  fn tree_orders_children() {
    let st = |path: &str, order: i64| (PageState { path: path.into(), order, id: Some(1), ..Default::default() }, "clean");
    let flat = vec![st("/B", 1), st("/A", 0), st("/A/Two", 1), st("/A/One", 0)];
    let tree = build_tree(&flat, "/");
    assert_eq!(tree.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(), vec!["A", "B"]);
    assert_eq!(tree[0].children.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(), vec!["One", "Two"]);
  }

  #[tokio::test]
  async fn drafts_round_trip_locally() {
    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(&dir.path().join("singl.db")).await.unwrap();
    db::settings::set_azure_wiki_url(&pool, "https://dev.azure.com/o/p/_wiki/wikis/p.wiki").await.unwrap();
    let ws = Workspace::new(Some(dir.path().join("ws")));
    let w = Wiki::open(&pool, &ws).await.unwrap();
    // Pretend a sync brought one page.
    let file = "Home.md".to_string();
    write_file(&w.work(&file).unwrap(), "# Home").unwrap();
    write_file(&w.base(&file).unwrap(), "# Home").unwrap();
    let state = State {
      pages: vec![PageState { path: "/Home".into(), id: Some(1), file, etag: "e1".into(), base_hash: hash("# Home"), order: 0, conflict: false }],
      ..Default::default()
    };
    w.save_state(&state).unwrap();
    assert_eq!(w.page("/Home").await.unwrap().status, "clean");
    assert_eq!(w.save("/Home", "# Home\r\n\r\nMore").await.unwrap().status, "modified");
    let child = w.create("/Home", "Set-up guide", "Steps").await.unwrap();
    assert_eq!(child.file, "Home/Set%2Dup-guide.md");
    assert_eq!(child.status, "new");
    let tree = w.tree().await.unwrap();
    assert_eq!(tree.changed.len(), 2);
    assert_eq!(tree.pages[0].children[0].title, "Set-up guide");
    w.discard("/Home").await.unwrap();
    assert_eq!(w.page("/Home").await.unwrap().content, "# Home");
    w.discard("/Home/Set-up guide").await.unwrap();
    assert!(w.page("/Home/Set-up guide").await.is_err());
    // Moving a draft-only page is local.
    w.create("/", "Draft", "x").await.unwrap();
    w.create("/Draft", "Kid", "y").await.unwrap();
    let np = w.move_page("/Draft", "/Home", "Renamed", "").await.unwrap();
    assert_eq!(np, "/Home/Renamed");
    let kid = w.page("/Home/Renamed/Kid").await.unwrap();
    assert_eq!((kid.file.as_str(), kid.content.as_str()), ("Home/Renamed/Kid.md", "y"));
    assert!(!w.work("Draft.md").unwrap().exists());
    assert_eq!(w.search("y", 10).await.unwrap().len(), 1);

    // An image link to a file that isn't in .attachments is flagged, on its line.
    let md = "# Pics

![a](/.attachments/shot%201.png)
";
    let issues = w.check(md).unwrap();
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].line, 3);
    assert!(issues[0].message.contains("shot 1.png"));
    write_bytes(&w.dir.join(ATTACHMENTS).join("shot 1.png"), b"png").unwrap();
    assert!(w.check(md).unwrap().is_empty());
  }
}

//! Assistant tools: Azure DevOps wiki (the Azure Wiki page). Edits change the
//! local draft only; `wiki_publish`, `wiki_move_page` and `wiki_delete_page`
//! change Azure DevOps and ask the user every time (see `ALWAYS_ASK`).
//! Each tool calls the same singl-core function as `src-tauri/src/commands/wiki.rs`.

use serde_json::{Value, json};

use super::entities::replace_passage;
use super::{Args, Risk, Tool, schema, ser, tool};
use crate::assistant::Assistant;
use crate::wiki::{PageNode, Wiki, lint};
use crate::{CoreError, Result};

async fn wiki(a: &Assistant) -> Result<Wiki> {
  Wiki::open(&a.pool().await, &a.workspace()).await
}

fn no_progress(_: crate::wiki::SyncProgress) {}

/// `- Title [status] (/path)` lines, indented by depth.
fn outline(nodes: &[PageNode], depth: usize, max_depth: usize, out: &mut Vec<String>) {
  for n in nodes {
    let mark = if n.status == "clean" { String::new() } else { format!(" [{}]", n.status) };
    let more = if depth + 1 >= max_depth && !n.children.is_empty() { format!(" (+{} sub-pages)", n.children.len()) } else { String::new() };
    out.push(format!("{}- {}{mark}{more}  ({})", "  ".repeat(depth), n.title, n.path));
    if depth + 1 < max_depth {
      outline(&n.children, depth + 1, max_depth, out);
    }
  }
}

fn subtree<'a>(nodes: &'a [PageNode], path: &str) -> Option<&'a PageNode> {
  for n in nodes {
    if n.path.eq_ignore_ascii_case(path) {
      return Some(n);
    }
    if let Some(found) = subtree(&n.children, path) {
      return Some(found);
    }
  }
  None
}

pub const MARKDOWN_RULES: &str = "Write only markdown the Azure DevOps wiki renders: `# ` headings (space after #), \
**bold**, *italic*, ~~strike~~, `code`, fenced code with a language, > quotes, ---, - / 1. lists, - [ ] task lists, \
GFM tables, links to wiki pages by path ([Text](/Parent/Page-Name)), images ![alt](/.attachments/x.png =400x), \
:emoji:, $math$ and $$math$$, ::: mermaid … ::: (not ```mermaid), ::: video … :::, [[_TOC_]], [[_TOSP_]], \
@<user-id>, #123 work items, and simple HTML (<details><summary>, <sub>, <sup>, <br>, <u>, <span style>). \
Not supported: ==highlight==, footnotes [^1], [[Page]] wiki links, ~sub~ / ^sup^, definition lists, \
<script>/<iframe>. Keep everything else on the page exactly as it is. \
Images: save the image file into the wiki mirror's `.attachments` folder (wiki_tree shows the mirror folder; \
use a unique file name), then link it as ![alt](/.attachments/<file name>). Never link an image you have not \
saved there or seen in Azure; publishing stops on any image that is in neither place, and uploads the rest.";

pub fn tools() -> Vec<Tool> {
  let path = json!({ "type": "string", "description": "Page path as in wiki_tree, e.g. \"/Parent/Child Page\"." });
  vec![
    tool(
      "wiki_tree",
      "The Azure DevOps wiki's page tree (from the local mirror) with each page's draft status: clean, modified \
       (unpublished edits), new (never published) or conflict (Azure changed it while a draft was open). Lists \
       unpublished changes. Run wiki_sync first if the mirror is empty or stale.",
      schema(
        json!({
          "under": { "type": "string", "description": "Only this page's sub-tree. Default: the whole wiki." },
          "depth": { "type": "integer", "description": "Levels to show. Default 4." },
        }),
        &[],
      ),
      Risk::Read,
      |a, args, _| async move {
        let w = wiki(&a).await?;
        let tree = w.tree().await?;
        let x = Args(&args);
        let depth = x.i64("depth").unwrap_or(4).clamp(1, 20) as usize;
        let mut lines = Vec::new();
        match x.str("under") {
          Some(under) => {
            let node = subtree(&tree.pages, &crate::wiki::paths::normalize(under))
              .ok_or_else(|| CoreError::NotFound(format!("No page \"{under}\".")))?;
            outline(std::slice::from_ref(node), 0, depth, &mut lines);
          }
          None => outline(&tree.pages, 0, depth, &mut lines),
        }
        if lines.is_empty() {
          lines.push("The mirror is empty. Run wiki_sync to download the wiki.".into());
        }
        ser(&json!({
          "wiki": tree.wiki_name,
          "url": tree.wiki_url,
          "mirrorFolder": tree.folder,
          "attachmentsFolder": std::path::Path::new(&tree.folder).join(".attachments").display().to_string(),
          "syncedAt": tree.synced_at,
          "unpublished": tree.changed,
          "tree": lines.join("\n"),
        }))
      },
    ),
    tool(
      "wiki_read_page",
      "A wiki page's markdown: the local draft (what the editor shows) and, with `published`, Azure's copy too, plus \
       its status and markdown issues.",
      schema(
        json!({ "path": path, "published": { "type": "boolean", "description": "Also return Azure's copy. Default false." } }),
        &["path"],
      ),
      Risk::Read,
      |a, args, _| async move {
        let x = Args(&args);
        let page = wiki(&a).await?.page(x.need("path")?).await?;
        let mut v = serde_json::to_value(&page).map_err(|e| CoreError::Invalid(e.to_string()))?;
        if !x.bool("published").unwrap_or(false) {
          if let Some(o) = v.as_object_mut() {
            o.remove("published");
          }
        }
        ser(&v)
      },
    ),
    tool(
      "wiki_search",
      "Search wiki page titles and drafts (case-insensitive). Returns matching pages with up to 5 matching lines each.",
      schema(json!({ "query": { "type": "string" }, "limit": { "type": "integer", "description": "Default 30." } }), &["query"]),
      Risk::Read,
      |a, args, _| async move {
        let x = Args(&args);
        let limit = x.i64("limit").unwrap_or(30).clamp(1, 200) as usize;
        ser(&wiki(&a).await?.search(x.need("query")?, limit).await?)
      },
    ),
    tool(
      "wiki_check_markdown",
      "Check markdown against what the Azure DevOps wiki renders. Give `content`, or `path` to check a page's draft.",
      schema(json!({ "content": { "type": "string" }, "path": path }), &[]),
      Risk::Read,
      |a, args, _| async move {
        let x = Args(&args);
        let content = match (args.get("content").and_then(Value::as_str), x.str("path")) {
          (Some(c), _) => c.to_string(),
          (None, Some(p)) => wiki(&a).await?.page(p).await?.content,
          _ => return Err(CoreError::Invalid("Give content or path.".into())),
        };
        let issues = match wiki(&a).await {
          Ok(w) => w.check(&content)?,
          Err(_) => lint::check(&content),
        };
        if issues.is_empty() { Ok("No issues: Azure DevOps renders all of it.".into()) } else { ser(&issues) }
      },
    ),
    tool(
      "wiki_edit_page",
      &format!(
        "Change a wiki page's local draft (not Azure DevOps; the user publishes). Either `edits` (exact passages to \
         replace, each found once, preferred for small changes) or `content` (the whole new markdown). The page open \
         in the editor reloads. {MARKDOWN_RULES}"
      ),
      schema(
        json!({
          "path": path,
          "content": { "type": "string", "description": "The page's full new markdown." },
          "edits": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "oldText": { "type": "string", "description": "Exact passage in the draft, whitespace included." },
                "newText": { "type": "string" },
                "replaceAll": { "type": "boolean" },
              },
              "required": ["oldText", "newText"],
            },
          },
        }),
        &["path"],
      ),
      Risk::Write,
      |a, args, _| async move {
        let x = Args(&args);
        let path = x.need("path")?;
        let w = wiki(&a).await?;
        let content = if let Some(c) = args.get("content").and_then(Value::as_str) {
          c.to_string()
        } else {
          let edits = args.get("edits").and_then(Value::as_array).filter(|e| !e.is_empty())
            .ok_or_else(|| CoreError::Invalid("Give edits or content.".into()))?;
          let mut text = w.page(path).await?.content;
          for e in edits {
            let old = e.get("oldText").and_then(Value::as_str).unwrap_or_default();
            let new = e.get("newText").and_then(Value::as_str).unwrap_or_default();
            let all = e.get("replaceAll").and_then(Value::as_bool).unwrap_or(false);
            text = replace_passage(&text, old, new, all)?.0;
          }
          text
        };
        let page = w.save(path, &content).await?;
        ser(&json!({ "path": page.path, "status": page.status, "issues": page.issues, "note": "Saved as a draft. Not published." }))
      },
    ),
    tool(
      "wiki_create_page",
      &format!("Create a new wiki page as a local draft under `parent` (\"/\" for top level). It reaches Azure DevOps when published. {MARKDOWN_RULES}"),
      schema(
        json!({
          "parent": { "type": "string", "description": "Parent page path, or \"/\"." },
          "title": { "type": "string", "description": "Page title; no / \\ or #." },
          "content": { "type": "string", "description": "Markdown." },
        }),
        &["parent", "title"],
      ),
      Risk::Write,
      |a, args, _| async move {
        let x = Args(&args);
        let content = args.get("content").and_then(Value::as_str).unwrap_or_default();
        let page = wiki(&a).await?.create(x.need("parent")?, x.need("title")?, content).await?;
        ser(&json!({ "path": page.path, "status": page.status, "issues": page.issues, "note": "Created as a draft. Not published." }))
      },
    ),
    tool(
      "wiki_discard_draft",
      "Throw away a page's unpublished changes (back to Azure's copy). A new, never-published page is removed with its draft sub-pages.",
      schema(json!({ "path": path }), &["path"]),
      Risk::Write,
      |a, args, _| async move {
        wiki(&a).await?.discard(Args(&args).need("path")?).await?;
        Ok("Draft discarded.".into())
      },
    ),
    tool(
      "wiki_sync",
      "Download every page of the Azure DevOps wiki into the local mirror (with .order files and attachments). Pages \
       with unpublished drafts keep the draft; a draft of a page Azure changed meanwhile is flagged as a conflict.",
      schema(json!({}), &[]),
      Risk::Write,
      |a, _, _| async move { ser(&wiki(&a).await?.sync(&no_progress).await?) },
    ),
    tool(
      "wiki_export",
      "Sync, then export every wiki page with Azure's folder hierarchy (Parent.md + Parent/Child.md, .order files, \
       .attachments) to a folder: `folder`, or the workspace's azure-wiki/export/{wiki}. `drafts` exports local drafts \
       instead of Azure's copies.",
      schema(
        json!({ "folder": { "type": "string", "description": "Absolute folder path. Default: the workspace." }, "drafts": { "type": "boolean" } }),
        &[],
      ),
      Risk::Write,
      |a, args, _| async move {
        let x = Args(&args);
        let dest = x.str("folder").map(std::path::PathBuf::from);
        if dest.as_ref().is_some_and(|d| !d.is_absolute()) {
          return Err(CoreError::Invalid("folder must be an absolute path.".into()));
        }
        ser(&wiki(&a).await?.export(dest, x.bool("drafts").unwrap_or(false), &no_progress).await?)
      },
    ),
    tool(
      "wiki_publish",
      "Push drafts to Azure DevOps. Call this ONLY when the user's latest message explicitly asks to publish or push \
       to Azure (\"publish it\", \"push to Azure\"). Never publish on your own after editing; say the draft is ready \
       instead. Images the page references that are in the mirror's `.attachments/` folder but not in Azure are        uploaded first (this also works for a page with no text changes, to fix broken images). Give `paths`, or        `all` for every unpublished page. A page Azure changed since the last sync fails \
       with CONFLICT unless `force` (which overwrites Azure's change; only when the user says so). The user approves \
       every call.",
      schema(
        json!({
          "paths": { "type": "array", "items": { "type": "string" } },
          "all": { "type": "boolean" },
          "force": { "type": "boolean" },
          "comment": { "type": "string", "description": "Revision comment shown in the page history." },
        }),
        &[],
      ),
      Risk::Destructive,
      |a, args, _| async move {
        let x = Args(&args);
        let w = wiki(&a).await?;
        let force = x.bool("force").unwrap_or(false);
        let comment = x.str("comment").unwrap_or_default();
        if x.bool("all").unwrap_or(false) {
          return ser(&w.publish_all(force, comment).await?);
        }
        let paths = x.strings("paths");
        if paths.is_empty() {
          return Err(CoreError::Invalid("Give paths, or all: true.".into()));
        }
        let mut out = Vec::new();
        for p in paths {
          out.push(w.publish(&p, force, comment).await?);
        }
        ser(&out)
      },
    ),
    tool(
      "wiki_move_page",
      "Move and/or rename a wiki page with its sub-pages. Published pages move in Azure DevOps right away. The user approves every call.",
      schema(
        json!({
          "path": path,
          "newParent": { "type": "string", "description": "New parent path, or \"/\". Default: the current parent." },
          "newTitle": { "type": "string", "description": "Default: the current title." },
          "comment": { "type": "string" },
        }),
        &["path"],
      ),
      Risk::Destructive,
      |a, args, _| async move {
        let x = Args(&args);
        let path = crate::wiki::paths::normalize(x.need("path")?);
        let parent = x.str("newParent").map(String::from).unwrap_or_else(|| crate::wiki::paths::parent(&path));
        let title = x.str("newTitle").map(String::from).unwrap_or_else(|| crate::wiki::paths::title(&path).to_string());
        let np = wiki(&a).await?.move_page(&path, &parent, &title, x.str("comment").unwrap_or_default()).await?;
        Ok(format!("Moved to {np}."))
      },
    ),
    tool(
      "wiki_delete_page",
      "Delete a wiki page and all its sub-pages, in Azure DevOps and locally. Only when the user asked for it. The user approves every call.",
      schema(json!({ "path": path, "comment": { "type": "string" } }), &["path"]),
      Risk::Destructive,
      |a, args, _| async move {
        let x = Args(&args);
        let n = wiki(&a).await?.delete(x.need("path")?, x.str("comment").unwrap_or_default()).await?;
        Ok(format!("Deleted {n} page(s)."))
      },
    ),
  ]
}

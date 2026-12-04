//! Wiki addresses: the web URL set in Settings, page paths (`/Parent/Child`)
//! and the file names Azure DevOps gives pages in the wiki's git repository.

use crate::{CoreError, Result};

/// Where a wiki lives, from its web URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WikiTarget {
  /// Everything before `/_wiki`: `https://dev.azure.com/org/project`, or
  /// `https://server/tfs/collection/project` on Azure DevOps Server.
  pub prefix: String,
  /// The wiki's name or id, e.g. `project.wiki`.
  pub wiki: String,
}

/// Parses `https://dev.azure.com/{org}/{project}/_wiki/wikis/{wiki}[/{id}/{title}]`
/// (also `{org}.visualstudio.com` and Azure DevOps Server URLs).
pub fn parse_url(url: &str) -> Result<WikiTarget> {
  let url = url.trim().trim_end_matches('/');
  let bad = || {
    CoreError::Invalid(
      "The wiki URL should look like https://dev.azure.com/{org}/{project}/_wiki/wikis/{wiki}. \
       Open the wiki in Azure DevOps and copy the address."
        .into(),
    )
  };
  if !(url.starts_with("https://") || url.starts_with("http://")) {
    return Err(bad());
  }
  let lower = url.to_ascii_lowercase();
  let marker = "/_wiki/wikis/";
  let at = lower.find(marker).ok_or_else(bad)?;
  let prefix = &url[..at];
  let rest = &url[at + marker.len()..];
  let wiki = decode(rest.split(['/', '?', '#']).next().unwrap_or_default());
  // The prefix needs a host and at least a project segment after it.
  let after_scheme = prefix.split_once("://").map(|(_, r)| r).unwrap_or_default();
  if wiki.is_empty() || !after_scheme.contains('/') {
    return Err(bad());
  }
  Ok(WikiTarget { prefix: prefix.to_string(), wiki })
}

/// Decodes `%XX` escapes; anything malformed stays as written.
pub fn decode(s: &str) -> String {
  let bytes = s.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' && i + 2 < bytes.len() {
      if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
        out.push(b);
        i += 3;
        continue;
      }
    }
    out.push(bytes[i]);
    i += 1;
  }
  String::from_utf8_lossy(&out).into_owned()
}

/// The file name (without `.md`) Azure DevOps uses for a page title: spaces
/// become `-`, and `-` and characters that can't be in a file name are
/// `%XX`-escaped (e.g. `Set-up guide` → `Set%2Dup-guide`).
pub fn file_stem(title: &str) -> String {
  let mut out = String::with_capacity(title.len());
  for c in title.chars() {
    match c {
      ' ' => out.push('-'),
      '-' | '%' | ':' | '<' | '>' | '*' | '?' | '|' | '"' | '\\' | '/' | '#' => {
        let mut buf = [0u8; 4];
        for b in c.encode_utf8(&mut buf).bytes() {
          out.push_str(&format!("%{b:02X}"));
        }
      }
      c if (c as u32) < 0x20 => out.push_str(&format!("%{:02X}", c as u32)),
      c => out.push(c),
    }
  }
  out
}

/// `/Parent/Child` → `Parent/Child.md`.
pub fn file_for(path: &str) -> String {
  let segs: Vec<String> = segments(path).iter().map(|s| file_stem(s)).collect();
  format!("{}.md", segs.join("/"))
}

/// The folder holding a page's sub-pages: `Parent/Child.md` → `Parent/Child`.
pub fn children_dir(file: &str) -> &str {
  file.strip_suffix(".md").unwrap_or(file)
}

/// `/A/B` → `["A", "B"]`.
pub fn segments(path: &str) -> Vec<&str> {
  path.split('/').filter(|s| !s.is_empty()).collect()
}

/// A path in canonical form: leading `/`, no trailing or doubled slashes.
pub fn normalize(path: &str) -> String {
  let segs = segments(path.trim());
  if segs.is_empty() { "/".into() } else { format!("/{}", segs.join("/")) }
}

/// `/A/B` → `/A`; `/A` → `/`.
pub fn parent(path: &str) -> String {
  let segs = segments(path);
  if segs.len() <= 1 { "/".into() } else { format!("/{}", segs[..segs.len() - 1].join("/")) }
}

/// The last segment, the page's title.
pub fn title(path: &str) -> &str {
  segments(path).last().copied().unwrap_or("")
}

/// `parent` + `/` + `title`.
pub fn join(parent: &str, title: &str) -> String {
  let parent = normalize(parent);
  if parent == "/" { format!("/{title}") } else { format!("{parent}/{title}") }
}

/// True when `path` is `ancestor` or under it.
pub fn is_within(path: &str, ancestor: &str) -> bool {
  ancestor == "/" || path == ancestor || path.starts_with(&format!("{ancestor}/"))
}

/// Checks a page title against Azure DevOps' rules.
pub fn check_title(title: &str) -> Result<()> {
  let t = title;
  let bad = |why: &str| Err(CoreError::Invalid(format!("Page title \"{t}\" {why}")));
  if t.trim().is_empty() {
    return bad("is empty.");
  }
  if t != t.trim() {
    return bad("starts or ends with a space.");
  }
  if t.starts_with('.') || t.ends_with('.') {
    return bad("can't start or end with a period.");
  }
  if t.contains(['/', '\\', '#']) {
    return bad("can't contain / \\ or #.");
  }
  if t.chars().any(|c| (c as u32) < 0x20) {
    return bad("contains a control character.");
  }
  if t.chars().count() > 235 {
    return bad("is longer than 235 characters.");
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn parses_cloud_and_server_urls() {
    let t = parse_url("https://dev.azure.com/org/My%20Proj/_wiki/wikis/My-Proj.wiki/12/Home").unwrap();
    assert_eq!(t.prefix, "https://dev.azure.com/org/My%20Proj");
    assert_eq!(t.wiki, "My-Proj.wiki");
    let t = parse_url("https://org.visualstudio.com/Proj/_wiki/wikis/Proj.wiki/").unwrap();
    assert_eq!(t.prefix, "https://org.visualstudio.com/Proj");
    let t = parse_url("https://tfs.local/tfs/Coll/Proj/_wiki/wikis/Docs?pagePath=%2FA").unwrap();
    assert_eq!((t.prefix.as_str(), t.wiki.as_str()), ("https://tfs.local/tfs/Coll/Proj", "Docs"));
    assert!(parse_url("https://dev.azure.com/org/proj/_git/repo").is_err());
    assert!(parse_url("dev.azure.com/org/proj/_wiki/wikis/x").is_err());
  }

  #[test]
  fn file_names_follow_azure() {
    assert_eq!(file_stem("Set-up guide"), "Set%2Dup-guide");
    assert_eq!(file_stem("A: B?"), "A%3A-B%3F");
    assert_eq!(file_for("/Parent Page/Child-1"), "Parent-Page/Child%2D1.md");
    assert_eq!(children_dir("Parent-Page/Child.md"), "Parent-Page/Child");
  }

  #[test]
  fn path_helpers() {
    assert_eq!(normalize("A//B/"), "/A/B");
    assert_eq!(parent("/A/B"), "/A");
    assert_eq!(parent("/A"), "/");
    assert_eq!(join("/", "X"), "/X");
    assert_eq!(join("/A", "X"), "/A/X");
    assert!(is_within("/A/B", "/A"));
    assert!(!is_within("/AB", "/A"));
    assert_eq!(decode("a%20b%2"), "a b%2");
    assert!(check_title("Ok title").is_ok());
    assert!(check_title("a/b").is_err());
    assert!(check_title(" x").is_err());
  }
}

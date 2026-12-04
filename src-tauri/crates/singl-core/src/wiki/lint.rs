//! Markdown checks against what the Azure DevOps wiki renders. Everything the
//! wiki supports passes; syntax it shows as plain text (or not at all) is
//! reported with the Azure way to write it.
//!
//! Azure DevOps wiki markdown: headings (`# ` with a space), paragraphs, line
//! breaks, `**bold**`, `*italic*`, `~~strike~~`, inline code, fenced code with
//! a language, blockquotes, `---`, bullet / numbered lists, `- [ ]` task
//! lists, GFM tables, links (wiki paths like `/Parent/Page`, anchors, URLs),
//! images (`![alt](/.attachments/x.png =500x)`), `:emoji:`, `$math$` /
//! `$$math$$`, `::: mermaid`, `::: video`, `:::query-table <id>:::`,
//! `[[_TOC_]]`, `[[_TOSP_]]`, `@<user id>`, `#123` work items, YAML front
//! matter (shown as a table), and a subset of HTML (`<details>`, `<sub>`,
//! `<sup>`, `<br>`, `<span>`, `<div>`, `<u>`, `<font>`, …).

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
  /// 1-based.
  pub line: usize,
  /// `error` stops a publish; `warning` is shown.
  pub severity: &'static str,
  pub message: String,
}

pub fn has_errors(issues: &[Issue]) -> bool {
  issues.iter().any(|i| i.severity == "error")
}

pub fn check(md: &str) -> Vec<Issue> {
  let mut out = Vec::new();
  let mut push = |line: usize, severity: &'static str, message: String| out.push(Issue { line, severity, message });
  let mut fence: Option<(String, usize)> = None;
  let mut container: Option<usize> = None;
  let mut math_block: Option<usize> = None;

  for (i, raw) in md.lines().enumerate() {
    let n = i + 1;
    let line = raw.trim_end();
    let trimmed = line.trim_start();

    // Fenced code: everything inside is literal.
    if let Some((marker, _)) = &fence {
      if trimmed.starts_with(marker.as_str()) && trimmed.trim_start_matches(marker.chars().next().unwrap_or('`')).trim().is_empty() {
        fence = None;
      }
      continue;
    }
    if let Some(marker) = fence_marker(trimmed) {
      let lang = trimmed[marker.len()..].trim().to_ascii_lowercase();
      if lang == "mermaid" {
        push(n, "warning", "Write Mermaid diagrams as a `::: mermaid` … `:::` block; that is the form every Azure DevOps version renders.".into());
      }
      fence = Some((marker, n));
      continue;
    }

    if math_block.is_some() {
      if trimmed.ends_with("$$") {
        math_block = None;
      }
      continue;
    }
    if trimmed.starts_with("$$") && !(trimmed.len() > 2 && trimmed[2..].contains("$$")) {
      math_block = Some(n);
      continue;
    }

    // `:::` containers (mermaid, video, query-table). Inside mermaid etc. is literal.
    if trimmed.starts_with(":::") {
      let rest = trimmed.trim_start_matches(':').trim();
      if container.is_some() {
        if rest.is_empty() {
          container = None;
        }
        continue;
      }
      // `:::query-table <id>:::` is one line.
      if rest.ends_with(":::") || rest.is_empty() {
        continue;
      }
      let kind = rest.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
      if !["mermaid", "video", "query-table"].contains(&kind.as_str()) {
        push(n, "warning", format!("`::: {kind}` is not an Azure DevOps block; only `::: mermaid`, `::: video` and `:::query-table` render."));
      }
      container = Some(n);
      continue;
    }
    if container.is_some() {
      continue;
    }

    let text = strip_inline_code(line);

    if let Some(h) = heading_without_space(trimmed) {
      push(n, "warning", format!("Azure DevOps needs a space after the `{h}` of a heading."));
    }
    if text.contains("==") && has_pair(&text, "==") {
      push(n, "warning", "`==highlight==` is not supported; use `<mark>text</mark>` or bold.".into());
    }
    if let Some(pos) = text.find("[^") {
      if text[pos..].contains(']') {
        push(n, "warning", "Footnotes (`[^1]`) are not supported in Azure DevOps wikis; use a link or a Notes section.".into());
      }
    }
    for cap in wiki_links(&text) {
      if cap != "_TOC_" && cap != "_TOSP_" {
        push(n, "warning", format!("`[[{cap}]]` wiki links are not supported; link with `[{cap}](/Path/To/{})`.", cap.replace(' ', "-")));
      }
    }
    if trimmed.starts_with('>') {
      let after = trimmed.trim_start_matches('>').trim_start().to_ascii_uppercase();
      for kind in ["[!NOTE]", "[!TIP]", "[!IMPORTANT]", "[!WARNING]", "[!CAUTION]"] {
        if after.starts_with(kind) {
          push(n, "warning", format!("`> {kind}` alerts may show as a plain quote in Azure DevOps; a bold label (`> **Note:** …`) always works."));
        }
      }
    }
    if text.contains("\\(") && text.contains("\\)") {
      push(n, "warning", "Write inline math as `$…$` (and blocks as `$$…$$`); `\\(…\\)` is not rendered.".into());
    }
    if single_tilde_sub(&text) {
      push(n, "warning", "`~sub~` is not supported; use `<sub>text</sub>`.".into());
    }
    if caret_sup(&text) {
      push(n, "warning", "`^sup^` is not supported; use `<sup>text</sup>`.".into());
    }
    if trimmed.starts_with(": ") && i > 0 {
      push(n, "warning", "Definition lists (`: definition`) are not supported; use a list or table.".into());
    }
    let lower = text.to_ascii_lowercase();
    for tag in ["<script", "<style", "<iframe", "<form", "<input", "<object", "<embed"] {
      if lower.contains(tag) {
        push(n, "warning", format!("`{tag}>` is stripped by the Azure DevOps wiki."));
      }
    }
    for link in md_file_links(&text) {
      push(n, "warning", format!("Link `{link}` points at a .md file; wiki links use the page path, e.g. `/Parent/Page-Name`."));
    }
  }

  if let Some((_, n)) = fence {
    out.push(Issue { line: n, severity: "error", message: "This code block is never closed.".into() });
  }
  if let Some(n) = container {
    out.push(Issue { line: n, severity: "error", message: "This `:::` block is never closed with `:::`.".into() });
  }
  if let Some(n) = math_block {
    out.push(Issue { line: n, severity: "error", message: "This `$$` math block is never closed.".into() });
  }
  out
}

fn fence_marker(line: &str) -> Option<String> {
  for c in ['`', '~'] {
    let count = line.chars().take_while(|&x| x == c).count();
    if count >= 3 {
      return Some(c.to_string().repeat(count));
    }
  }
  None
}

/// Drops `code spans` so their content isn't checked.
fn strip_inline_code(line: &str) -> String {
  let mut out = String::new();
  let mut in_code = false;
  for c in line.chars() {
    if c == '`' {
      in_code = !in_code;
      continue;
    }
    if !in_code {
      out.push(c);
    }
  }
  out
}

fn heading_without_space(line: &str) -> Option<String> {
  let hashes = line.chars().take_while(|&c| c == '#').count();
  if (1..=6).contains(&hashes) {
    let next = line[hashes..].chars().next()?;
    if next.is_alphanumeric() && !line[hashes..].starts_with(|c: char| c.is_ascii_digit()) {
      return Some("#".repeat(hashes));
    }
  }
  None
}

fn has_pair(text: &str, marker: &str) -> bool {
  let parts: Vec<&str> = text.split(marker).collect();
  parts.len() >= 3 && parts[1..parts.len() - 1].iter().any(|p| !p.trim().is_empty() && !p.starts_with(' '))
}

fn wiki_links(text: &str) -> Vec<String> {
  let mut out = Vec::new();
  let mut rest = text;
  while let Some(start) = rest.find("[[") {
    let after = &rest[start + 2..];
    match after.find("]]") {
      Some(end) => {
        out.push(after[..end].to_string());
        rest = &after[end + 2..];
      }
      None => break,
    }
  }
  out
}

/// `H~2~O`: one tilde on each side, not `~~`.
fn single_tilde_sub(text: &str) -> bool {
  let cleaned = text.replace("~~", "");
  let b = cleaned.as_bytes();
  let idx: Vec<usize> = b.iter().enumerate().filter(|(_, c)| **c == b'~').map(|(i, _)| i).collect();
  idx.windows(2).any(|w| {
    let inner = &cleaned[w[0] + 1..w[1]];
    !inner.is_empty() && !inner.contains(' ') && w[0] > 0 && b[w[0] - 1].is_ascii_alphanumeric()
  })
}

/// `x^2^`.
fn caret_sup(text: &str) -> bool {
  let b = text.as_bytes();
  let idx: Vec<usize> = b.iter().enumerate().filter(|(_, c)| **c == b'^').map(|(i, _)| i).collect();
  idx.windows(2).any(|w| {
    let inner = &text[w[0] + 1..w[1]];
    !inner.is_empty() && !inner.contains(' ') && w[0] > 0 && b[w[0] - 1].is_ascii_alphanumeric() && !text[..w[0]].ends_with("[")
  })
}

fn md_file_links(text: &str) -> Vec<String> {
  let mut out = Vec::new();
  let mut rest = text;
  while let Some(start) = rest.find("](") {
    let after = &rest[start + 2..];
    let Some(end) = after.find(')') else { break };
    let target = after[..end].split_whitespace().next().unwrap_or("");
    let path = target.split('#').next().unwrap_or("");
    if !path.contains("://") && path.to_ascii_lowercase().ends_with(".md") {
      out.push(target.to_string());
    }
    rest = &after[end..];
  }
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn azure_markdown_passes() {
    let md = "[[_TOC_]]\n\n# Title\n\n**b** *i* ~~s~~ `==x==`\n\n- [ ] task\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n\
              ![img](/.attachments/a.png =300x)\n\n::: mermaid\ngraph TD; A-->B\n:::\n\n$$\nx^2\n$$\n\n\
              ```js\nconst a = '==x==' // [[x]]\n```\n\n[Page](/Parent/Child-Page) H<sub>2</sub>O\n";
    assert_eq!(check(md), vec![]);
  }

  #[test]
  fn flags_unsupported_syntax() {
    let md = "#Title\n==hi==\nnote[^1]\n[[Other Page]]\n> [!NOTE]\nH~2~O\nx^2^\n[a](other.md)\n```mermaid\ngraph\n```\n";
    let lines: Vec<usize> = check(md).iter().map(|i| i.line).collect();
    assert_eq!(lines, vec![1, 2, 3, 4, 5, 6, 7, 8, 9]);
  }

  #[test]
  fn unclosed_blocks_are_errors() {
    assert!(has_errors(&check("```\ncode")));
    assert!(has_errors(&check("::: mermaid\ngraph")));
    assert!(!has_errors(&check(":::query-table 123:::")));
  }
}

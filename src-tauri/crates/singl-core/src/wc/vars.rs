//! `{{name}}` templating and the JSON paths extracts use.
//!
//! Lookup order, last wins: environment variables, then the collection's, then
//! values set during the current run (extracts), then built-ins:
//! `baseUrl` (`https://host/Windchill`), `odata` (`{baseUrl}/servlet/odata`),
//! `version` (the environment's API version, `v5` when unset),
//! `$timestamp` (unix seconds) and `$guid`.

use std::collections::BTreeMap;

use serde_json::Value;

use super::KeyValue;
use crate::{CoreError, Result};

pub type Vars = BTreeMap<String, String>;

/// Adds the enabled rows of `rows` to `vars`, overriding earlier values.
pub fn layer(vars: &mut Vars, rows: &[KeyValue]) {
  for r in rows.iter().filter(|r| r.enabled && !r.key.trim().is_empty()) {
    vars.insert(r.key.trim().to_string(), r.value.clone());
  }
}

/// Replaces every `{{name}}` in `text`. Unknown names are an error that lists them all,
/// so a request is never sent with a placeholder still in it.
pub fn render(text: &str, vars: &Vars) -> Result<String> {
  let mut out = String::with_capacity(text.len());
  let mut missing: Vec<String> = Vec::new();
  let mut rest = text;
  while let Some(start) = rest.find("{{") {
    out.push_str(&rest[..start]);
    let after = &rest[start + 2..];
    let Some(end) = after.find("}}") else {
      out.push_str(&rest[start..]);
      rest = "";
      break;
    };
    let name = after[..end].trim();
    match lookup(name, vars) {
      Some(v) => out.push_str(&v),
      None => {
        if !missing.iter().any(|m| m == name) {
          missing.push(name.to_string());
        }
      }
    }
    rest = &after[end + 2..];
  }
  out.push_str(rest);
  if missing.is_empty() {
    Ok(out)
  } else {
    Err(CoreError::Invalid(format!(
      "Unknown variable{} {}. Define {} on the environment or collection, or set {} with an extract.",
      if missing.len() > 1 { "s" } else { "" },
      missing.iter().map(|m| format!("{{{{{m}}}}}")).collect::<Vec<_>>().join(", "),
      if missing.len() > 1 { "them" } else { "it" },
      if missing.len() > 1 { "them" } else { "it" },
    )))
  }
}

fn lookup(name: &str, vars: &Vars) -> Option<String> {
  match name {
    "$timestamp" => Some(crate::db::now().to_string()),
    "$guid" => Some(uuid::Uuid::new_v4().to_string()),
    _ => vars.get(name).cloned(),
  }
}

/// Names used as `{{name}}` in `text`.
pub fn referenced(text: &str) -> Vec<String> {
  let mut out = Vec::new();
  let mut rest = text;
  while let Some(start) = rest.find("{{") {
    let after = &rest[start + 2..];
    let Some(end) = after.find("}}") else { break };
    let name = after[..end].trim().to_string();
    if !name.is_empty() && !out.contains(&name) {
      out.push(name);
    }
    rest = &after[end + 2..];
  }
  out
}

/// Follows a path like `value[0].ID`, `$.value[0]['@odata.id']` or `Number` into `v`.
pub fn json_path<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
  let path = path.trim();
  let path = path.strip_prefix('$').unwrap_or(path);
  let mut cur = v;
  let mut chars = path.chars().peekable();
  let mut key = String::new();
  let step = |cur: &'a Value, key: &str| -> Option<&'a Value> {
    match cur {
      Value::Object(m) => m.get(key),
      Value::Array(a) => key.parse::<usize>().ok().and_then(|i| a.get(i)),
      _ => None,
    }
  };
  while let Some(c) = chars.next() {
    match c {
      '.' => {
        if !key.is_empty() {
          cur = step(cur, &key)?;
          key.clear();
        }
      }
      '[' => {
        if !key.is_empty() {
          cur = step(cur, &key)?;
          key.clear();
        }
        let mut inner = String::new();
        for c in chars.by_ref() {
          if c == ']' {
            break;
          }
          inner.push(c);
        }
        let inner = inner.trim().trim_matches(|c| c == '\'' || c == '"');
        cur = step(cur, inner)?;
      }
      _ => key.push(c),
    }
  }
  if !key.is_empty() {
    cur = step(cur, &key)?;
  }
  Some(cur)
}

/// A JSON value as a variable: strings bare, everything else as JSON text.
pub fn as_var(v: &Value) -> String {
  match v {
    Value::String(s) => s.clone(),
    Value::Null => String::new(),
    other => other.to_string(),
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn vars(pairs: &[(&str, &str)]) -> Vars {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
  }

  #[test]
  fn renders_and_reports_every_unknown_name() {
    let v = vars(&[("odata", "https://h/Windchill/servlet/odata"), ("n", "0001")]);
    assert_eq!(render("{{odata}}/v5/ProdMgmt/Parts?$filter=Number eq '{{ n }}'", &v).unwrap(), "https://h/Windchill/servlet/odata/v5/ProdMgmt/Parts?$filter=Number eq '0001'");
    let err = render("{{a}} {{b}} {{a}}", &v).unwrap_err().to_string();
    assert!(err.contains("{{a}}, {{b}}"), "{err}");
    assert_eq!(render("no vars, odd {{ brace", &v).unwrap(), "no vars, odd {{ brace");
    assert_eq!(referenced("{{x}}/{{ y }}/{{x}}"), ["x", "y"]);
  }

  #[test]
  fn json_paths() {
    let v = json!({ "value": [{ "ID": "OR:wt.part.WTPart:1", "@odata.id": "Parts('1')" }], "n": 2 });
    assert_eq!(json_path(&v, "value[0].ID").unwrap(), "OR:wt.part.WTPart:1");
    assert_eq!(json_path(&v, "$.value[0]['@odata.id']").unwrap(), "Parts('1')");
    assert_eq!(json_path(&v, "$.n").unwrap(), 2);
    assert!(json_path(&v, "value[3].ID").is_none());
    assert_eq!(as_var(json_path(&v, "n").unwrap()), "2");
  }

  #[test]
  fn layers_override_in_order() {
    let mut v = Vars::new();
    layer(&mut v, &[KeyValue::new("a", "1"), KeyValue::new("b", "1")]);
    let mut off = KeyValue::new("b", "3");
    off.enabled = false;
    layer(&mut v, &[KeyValue::new("a", "2"), off]);
    assert_eq!(v, vars(&[("a", "2"), ("b", "1")]));
  }
}

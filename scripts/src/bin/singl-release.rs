//! Builds the NSIS installer and publishes it to the update folder that
//! Settings → Updates points at (see src-tauri/src/commands/updater.rs).
//! Port of `scripts/release.mjs`.
//!
//!   pnpm release --bump bugfix --notes "What changed" [--debug] [--dir "<folder>"] [--skip-build]
//!   pnpm release --edition wc --bump bugfix [--no-publish]
//!
//! Versions are major.minor.bugfix. --bump major|minor|bugfix raises the version in
//! src-tauri/tauri.conf.json (and package.json) before building: major resets minor and
//! bugfix, minor resets bugfix. --version x.y.z sets it outright. With neither, the current
//! version is built as is. Installed apps only update to a higher version.
//! --dir falls back to SINGL_UPDATE_DIR, then releases/ in the project.
//! --debug: Smart App Control blocks the fresh build scripts a release build needs;
//! a debug build reuses the ones `tauri dev` already ran.
//! --notes falls back to SINGL_RELEASE_NOTES (the Build Editions page passes notes that way,
//! so nothing has to survive cmd.exe quoting).
//! --no-publish builds the installer and leaves it in target/<profile>/bundle/nsis.
//!
//! --edition <id> builds editions/<id>.json instead of the full app: its own productName,
//! identifier and version (bumped in that file, not tauri.conf.json), only its modules
//! (SINGL_MODULES / NEXT_PUBLIC_SINGL_MODULES at build time), published to its updateDir
//! or releases/<id>. A different identifier lets it install beside the full app.
//! `mcp:<name>` modules (e.g. `mcp:wc-mcp`) build that singl-core binary for the edition
//! (its database is the edition's, via SINGL_APP_IDENTIFIER) and ship it next to the app's
//! exe as a Tauri externalBin.

use std::path::{Path, PathBuf};

use regex::Regex;
use serde_json::{Value, json};
use singl_scripts::{fail, iso_now, pnpm, project_root};

#[derive(Default)]
struct Opts {
  dir: Option<String>,
  bump: Option<String>,
  version: Option<String>,
  notes: String,
  skip_build: bool,
  debug: bool,
  edition: Option<String>,
  no_publish: bool,
}

fn parse_opts() -> Opts {
  let mut o = Opts::default();
  let mut it = std::env::args().skip(1);
  while let Some(arg) = it.next() {
    let (key, inline) = match arg.split_once('=') {
      Some((k, v)) if k.starts_with("--") => (k.to_string(), Some(v.to_string())),
      _ => (arg.clone(), None),
    };
    let mut value = |name: &str| inline.clone().or_else(|| it.next()).unwrap_or_else(|| fail(1, format!("{name} needs a value.")));
    match key.as_str() {
      "--dir" => o.dir = Some(value("--dir")),
      "--bump" => o.bump = Some(value("--bump")),
      "--version" => o.version = Some(value("--version")),
      "--notes" => o.notes = value("--notes"),
      "--skip-build" => o.skip_build = true,
      "--debug" => o.debug = true,
      "--edition" => o.edition = Some(value("--edition")),
      "--no-publish" => o.no_publish = true,
      // pnpm forwards a literal `--` when called as `pnpm release -- ...`.
      "--" => {}
      _ => fail(1, format!("Unknown option \"{arg}\".")),
    }
  }
  if o.notes.is_empty() {
    o.notes = std::env::var("SINGL_RELEASE_NOTES").unwrap_or_default();
  }
  o
}

/// An edition file, editions/<id>.json (written by the Build Editions page).
struct Edition {
  id: String,
  path: PathBuf,
  name: String,
  product_name: String,
  identifier: String,
  version: String,
  modules: String,
  /// singl-core MCP binaries to ship (`mcp:<name>` modules).
  mcp_bins: Vec<String>,
  update_dir: String,
}

fn valid_edition_id(id: &str) -> bool {
  !id.is_empty()
    && id.len() <= 40
    && !id.starts_with('-')
    && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn load_edition(root: &Path, id: &str) -> Edition {
  if !valid_edition_id(id) {
    fail(1, format!("Edition id \"{id}\" must be lowercase letters, digits and dashes."));
  }
  let path = root.join("editions").join(format!("{id}.json"));
  let v: Value = std::fs::read_to_string(&path)
    .ok()
    .and_then(|t| serde_json::from_str(&t).ok())
    .unwrap_or_else(|| fail(1, format!("Cannot read edition {}.", path.display())));
  let text = |key: &str| v[key].as_str().map(str::trim).unwrap_or("").to_string();
  let need = |key: &str| {
    let s = text(key);
    if s.is_empty() {
      fail(1, format!("{} has no {key}.", path.display()));
    }
    s
  };
  let modules: Vec<&str> = v["modules"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
  if modules.is_empty() {
    fail(1, format!("{} selects no modules.", path.display()));
  }
  let mcp_bins: Vec<String> = modules
    .iter()
    .filter_map(|m| m.strip_prefix("mcp:"))
    .inspect(|n| {
      if !n.ends_with("-mcp") || !valid_edition_id(n) {
        fail(1, format!("{} lists a bad MCP module \"mcp:{n}\".", path.display()));
      }
    })
    .map(String::from)
    .collect();
  Edition {
    mcp_bins,
    id: id.to_string(),
    name: text("name"),
    product_name: need("productName"),
    identifier: need("identifier"),
    version: need("version"),
    modules: modules.join(","),
    update_dir: text("updateDir"),
    path,
  }
}

/// Values from the checkout's .env files that must never end up in what ships.
fn secret_values(text: &str) -> Vec<(String, String)> {
  text
    .lines()
    .filter(|l| !l.trim_start().starts_with('#'))
    .filter_map(|l| l.split_once('='))
    .map(|(k, v)| (k.trim().to_string(), v.trim().trim_matches(['"', '\'']).to_string()))
    .filter(|(_, v)| v.len() >= 8 && !v.eq_ignore_ascii_case("true") && !v.eq_ignore_ascii_case("false"))
    .collect()
}

fn files_under(dir: &Path, out: &mut Vec<PathBuf>) {
  for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
    let p = entry.path();
    if p.is_dir() {
      files_under(&p, out);
    } else {
      out.push(p);
    }
  }
}

/// Fails the release if a value from .env / .env.local (app keys, private keys, database
/// URLs) shows up in the web bundle (out/) or a built exe. Prints names only, never values.
fn check_no_secrets(root: &Path, profile: &str) {
  let mut secrets = Vec::new();
  for name in [".env", ".env.local", ".env.production", ".env.production.local"] {
    if let Ok(text) = std::fs::read_to_string(root.join(name)) {
      secrets.extend(secret_values(&text));
    }
  }
  if secrets.is_empty() {
    return;
  }
  let mut files = Vec::new();
  files_under(&root.join("out"), &mut files);
  let bin = root.join("src-tauri").join("target").join(profile);
  files.extend(
    std::fs::read_dir(&bin)
      .into_iter()
      .flatten()
      .flatten()
      .map(|e| e.path())
      .filter(|p| p.extension().is_some_and(|x| x == "exe")),
  );
  let mut leaks = Vec::new();
  for file in &files {
    let Ok(data) = std::fs::read(file) else { continue };
    for (key, value) in &secrets {
      let wide: Vec<u8> = value.encode_utf16().flat_map(u16::to_le_bytes).collect();
      if contains(&data, value.as_bytes()) || contains(&data, &wide) {
        leaks.push(format!("  {key} in {}", file.display()));
      }
    }
  }
  if !leaks.is_empty() {
    fail(1, format!("Secret values from .env files are in the build; not publishing:
{}", leaks.join("
")));
  }
  println!("Checked {} built files: no .env secrets inside.", files.len());
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
  !needle.is_empty() && hay.windows(needle.len()).any(|w| w == needle)
}

/// The host target triple (`rustc -vV`), which Tauri expects on externalBin files.
fn host_triple() -> String {
  let out = std::process::Command::new("rustc").arg("-vV").output().unwrap_or_else(|e| fail(1, format!("Cannot run rustc: {e}")));
  String::from_utf8_lossy(&out.stdout)
    .lines()
    .find_map(|l| l.strip_prefix("host: "))
    .map(|t| t.trim().to_string())
    .unwrap_or_else(|| fail(1, "rustc -vV printed no host triple."))
}

/// Builds each MCP binary for the edition and stages it as
/// `<dir>/<name>-<triple>.exe`. Returns the externalBin paths (no suffix).
fn stage_mcp_bins(root: &Path, e: &Edition, debug: bool, dir: &Path) -> Vec<String> {
  if e.mcp_bins.is_empty() {
    return Vec::new();
  }
  let triple = host_triple();
  std::fs::create_dir_all(dir).unwrap_or_else(|err| fail(1, format!("Cannot create {}: {err}", dir.display())));
  let profile = if debug { "debug" } else { "release" };
  let mut out = Vec::new();
  for name in &e.mcp_bins {
    println!("Building MCP server {name} for edition {}", e.id);
    let mut cmd = std::process::Command::new("cargo");
    cmd.args(["build", "--manifest-path", "src-tauri/Cargo.toml", "-p", "singl-core", "--bin", name]);
    if !debug {
      cmd.arg("--release");
    }
    let status = cmd
      .current_dir(root)
      .env("SINGL_MODULES", &e.modules)
      .env("SINGL_APP_IDENTIFIER", &e.identifier)
      .status()
      .unwrap_or_else(|err| fail(1, format!("Cannot run cargo: {err}")));
    if !status.success() {
      fail(status.code().unwrap_or(1), format!("Building {name} failed."));
    }
    let ext = if cfg!(windows) { ".exe" } else { "" };
    let built = root.join("src-tauri").join("target").join(profile).join(format!("{name}{ext}"));
    let staged = dir.join(format!("{name}-{triple}{ext}"));
    std::fs::copy(&built, &staged).unwrap_or_else(|err| fail(1, format!("Cannot copy {}: {err}", built.display())));
    out.push(dir.join(name).display().to_string());
  }
  out
}

type Semver = (u64, u64, u64);

fn parse_semver(v: &str) -> Option<Semver> {
  let mut parts = v.split('.');
  let mut num = || parts.next().filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())).and_then(|p| p.parse().ok());
  let out = (num()?, num()?, num()?);
  parts.next().is_none().then_some(out)
}

/// The version to release, or `None` to build the current one as is.
fn next_version(current: &str, bump: Option<&str>, version: Option<&str>) -> Result<Option<String>, String> {
  if bump.is_none() && version.is_none() {
    return Ok(None);
  }
  if bump.is_some() && version.is_some() {
    return Err("Pass --bump or --version, not both.".into());
  }
  let (major, minor, bugfix) = parse_semver(current).ok_or_else(|| format!("Current version \"{current}\" is not major.minor.bugfix."))?;
  let next = match (version, bump) {
    (Some(v), _) => {
      parse_semver(v).ok_or_else(|| format!("--version must be major.minor.bugfix, got \"{v}\"."))?;
      v.to_string()
    }
    (None, Some("major")) => format!("{}.0.0", major + 1),
    (None, Some("minor")) => format!("{major}.{}.0", minor + 1),
    (None, Some("bugfix" | "patch")) => format!("{major}.{minor}.{}", bugfix + 1),
    (None, Some(other)) => return Err(format!("--bump must be major, minor or bugfix, got \"{other}\".")),
    (None, None) => unreachable!(),
  };
  if parse_semver(&next).expect("validated") <= (major, minor, bugfix) {
    return Err(format!("{next} is not higher than {current}; installed apps would not update."));
  }
  Ok(Some(next))
}

/// Swaps only the first `"version"` value (the top-level one in both files),
/// so the file keeps its formatting.
fn set_version_text(text: &str, to: &str) -> Option<String> {
  let re = Regex::new(r#"("version"\s*:\s*)"[^"]*""#).expect("valid regex");
  re.is_match(text).then(|| re.replacen(text, 1, format!("${{1}}\"{to}\"")).into_owned())
}

fn set_version(file: &Path, to: &str) {
  let text = std::fs::read_to_string(file).unwrap_or_else(|e| fail(1, format!("Cannot read {}: {e}", file.display())));
  let updated = set_version_text(&text, to).unwrap_or_else(|| fail(1, format!("No \"version\" field to update in {}.", file.display())));
  std::fs::write(file, updated).unwrap_or_else(|e| fail(1, format!("Cannot write {}: {e}", file.display())));
}

fn main() {
  let opts = parse_opts();
  let root = project_root().unwrap_or_else(|| fail(1, "Run from inside the singl checkout (no src-tauri/tauri.conf.json found)."));
  let edition = opts.edition.as_deref().map(|id| load_edition(&root, id));

  let conf_path = root.join("src-tauri").join("tauri.conf.json");
  let conf: Value = std::fs::read_to_string(&conf_path)
    .ok()
    .and_then(|t| serde_json::from_str(&t).ok())
    .unwrap_or_else(|| fail(1, format!("Cannot read {}.", conf_path.display())));
  let base_name = conf["productName"].as_str().unwrap_or_else(|| fail(1, "tauri.conf.json has no productName.")).to_string();
  let base_id = conf["identifier"].as_str().unwrap_or("").to_string();

  let (product_name, mut version) = match &edition {
    Some(e) => {
      // The full app's identifier or name would overwrite its install and data.
      if e.identifier == base_id || e.product_name.eq_ignore_ascii_case(&base_name) {
        fail(1, format!("Edition \"{}\" must use its own productName and identifier, not the full app's.", e.id));
      }
      (e.product_name.clone(), e.version.clone())
    }
    None => (base_name, conf["version"].as_str().unwrap_or_else(|| fail(1, "tauri.conf.json has no version.")).to_string()),
  };

  // Defaults to releases/ (releases/<id> for an edition); point Settings → Updates at the same folder.
  let dir = opts
    .dir
    .clone()
    .or_else(|| edition.as_ref().map(|e| e.update_dir.clone()).filter(|s| !s.is_empty()))
    .or_else(|| match edition {
      None => std::env::var("SINGL_UPDATE_DIR").ok().filter(|s| !s.trim().is_empty()),
      Some(_) => None,
    })
    .map(PathBuf::from)
    .map(|d| if d.is_absolute() { d } else { std::env::current_dir().unwrap_or_default().join(d) })
    .unwrap_or_else(|| match &edition {
      Some(e) => root.join("releases").join(&e.id),
      None => root.join("releases"),
    });

  match next_version(&version, opts.bump.as_deref(), opts.version.as_deref()) {
    Err(msg) => fail(1, msg),
    Ok(None) => {}
    Ok(Some(next)) => {
      match &edition {
        Some(e) => set_version(&e.path, &next),
        None => {
          set_version(&conf_path, &next);
          set_version(&root.join("package.json"), &next);
        }
      }
      println!("Version {version} -> {next}");
      version = next;
    }
  }

  if !opts.skip_build {
    let mut args: Vec<String> = ["tauri", "build", "--bundles", "nsis"].map(String::from).to_vec();
    if opts.debug {
      args.push("--debug".into());
    }
    if let Some(e) = &edition {
      // Merged over tauri.conf.json by `tauri build --config`.
      let overlay_dir = root.join("src-tauri").join("target").join("editions");
      std::fs::create_dir_all(&overlay_dir).unwrap_or_else(|err| fail(1, format!("Cannot create {}: {err}", overlay_dir.display())));
      let sidecars = stage_mcp_bins(&root, e, opts.debug, &overlay_dir.join(&e.id).join("bin"));
      let overlay_path = overlay_dir.join(format!("{}.conf.json", e.id));
      let mut overlay = json!({ "productName": e.product_name, "version": version, "identifier": e.identifier });
      if !sidecars.is_empty() {
        // Installed next to the app's exe as <name>.exe.
        overlay["bundle"] = json!({ "externalBin": sidecars });
      }
      std::fs::write(&overlay_path, serde_json::to_string_pretty(&overlay).expect("overlay serializes"))
        .unwrap_or_else(|err| fail(1, format!("Cannot write {}: {err}", overlay_path.display())));
      args.push("--config".into());
      args.push(overlay_path.display().to_string());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut cmd = pnpm(&refs);
    match &edition {
      Some(e) => {
        println!("Edition {} ({}): {}", e.id, e.product_name, e.modules);
        cmd.env("SINGL_MODULES", &e.modules)
          .env("SINGL_APP_IDENTIFIER", &e.identifier)
          .env("NEXT_PUBLIC_SINGL_MODULES", &e.modules)
          .env("NEXT_PUBLIC_SINGL_EDITION", if e.name.is_empty() { &e.id } else { &e.name });
      }
      None => {
        // A full build: nothing left over from an edition build in this shell.
        cmd.env_remove("SINGL_MODULES").env_remove("SINGL_APP_IDENTIFIER").env_remove("NEXT_PUBLIC_SINGL_MODULES").env_remove("NEXT_PUBLIC_SINGL_EDITION");
      }
    }
    let status = cmd.current_dir(&root).status().unwrap_or_else(|e| fail(1, format!("Cannot run pnpm: {e}")));
    if !status.success() {
      std::process::exit(status.code().unwrap_or(1));
    }
  }

  let installer = format!("{product_name}_{version}_x64-setup.exe");
  let profile = if opts.debug { "debug" } else { "release" };
  check_no_secrets(&root, profile);
  let built = root.join("src-tauri").join("target").join(profile).join("bundle").join("nsis").join(&installer);
  if !built.is_file() {
    fail(1, format!("Installer not found: {}", built.display()));
  }
  if opts.no_publish {
    println!("Built {product_name} {version}: {}", built.display());
    return;
  }

  std::fs::create_dir_all(&dir).unwrap_or_else(|e| fail(1, format!("Cannot create {}: {e}", dir.display())));
  // Installer first, manifest last, so a client never sees a version whose file is missing.
  std::fs::copy(&built, dir.join(&installer)).unwrap_or_else(|e| fail(1, format!("Cannot copy the installer: {e}")));
  let manifest = json!({ "version": version, "installer": installer, "notes": opts.notes, "publishedAt": iso_now() });
  let text = serde_json::to_string_pretty(&manifest).expect("manifest serializes") + "\n";
  std::fs::write(dir.join("latest.json"), text).unwrap_or_else(|e| fail(1, format!("Cannot write latest.json: {e}")));

  println!("Published {product_name} {version} to {}", dir.display());
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn bumps_versions() {
    assert_eq!(next_version("1.2.3", None, None), Ok(None));
    assert_eq!(next_version("1.2.3", Some("major"), None), Ok(Some("2.0.0".into())));
    assert_eq!(next_version("1.2.3", Some("minor"), None), Ok(Some("1.3.0".into())));
    assert_eq!(next_version("1.2.3", Some("bugfix"), None), Ok(Some("1.2.4".into())));
    assert_eq!(next_version("1.2.3", Some("patch"), None), Ok(Some("1.2.4".into())));
    assert_eq!(next_version("1.2.3", None, Some("1.10.0")), Ok(Some("1.10.0".into())));
  }

  #[test]
  fn rejects_bad_versions() {
    assert!(next_version("1.2.3", Some("minor"), Some("2.0.0")).is_err());
    assert!(next_version("1.2.3", Some("huge"), None).is_err());
    assert!(next_version("1.2.3", None, Some("1.2.3")).is_err());
    assert!(next_version("1.2.3", None, Some("1.1.9")).is_err());
    assert!(next_version("1.2.3", None, Some("1.2")).is_err());
    assert!(next_version("1.2", Some("bugfix"), None).is_err());
  }

  #[test]
  fn reads_secret_values() {
    let v = secret_values("# c
TWX_APP_KEY=\"abcd-1234-efgh\"
FLAG=true
SHORT=x
");
    assert_eq!(v, vec![("TWX_APP_KEY".to_string(), "abcd-1234-efgh".to_string())]);
    assert!(contains(b"..abcd-1234-efgh..", b"abcd-1234-efgh"));
  }

  #[test]
  fn edition_ids() {
    assert!(valid_edition_id("wc"));
    assert!(valid_edition_id("wc-2"));
    assert!(!valid_edition_id(""));
    assert!(!valid_edition_id("-wc"));
    assert!(!valid_edition_id("WC"));
    assert!(!valid_edition_id("../x"));
  }

  #[test]
  fn swaps_first_version_only() {
    let text = "{\n  \"name\": \"x\",\n  \"version\" : \"0.1.7\",\n  \"deps\": { \"version\": \"9.9.9\" }\n}\n";
    let out = set_version_text(text, "0.1.8").unwrap();
    assert_eq!(out, "{\n  \"name\": \"x\",\n  \"version\" : \"0.1.8\",\n  \"deps\": { \"version\": \"9.9.9\" }\n}\n");
    assert!(set_version_text("{}", "1.0.0").is_none());
  }
}

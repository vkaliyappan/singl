//! Build editions: which app modules this binary was built with.
//!
//! `pnpm release --edition <id>` sets `SINGL_MODULES` (comma-separated nav
//! hrefs, e.g. `/,/settings,/wc-api`) while compiling. Unset or empty means a
//! full build with every module. The frontend gets the same list as
//! `NEXT_PUBLIC_SINGL_MODULES` (see src/lib/modules.ts).

/// The baked-in module list; `None` for a full build.
pub fn baked() -> Option<&'static str> {
  option_env!("SINGL_MODULES").map(str::trim).filter(|s| !s.is_empty())
}

/// True when `href` is in `list`, or `list` is `None` (full build).
pub fn in_list(list: Option<&str>, href: &str) -> bool {
  match list {
    None => true,
    Some(list) => list.split(',').any(|m| m.trim() == href),
  }
}

/// True when this build includes the module at nav `href`.
pub fn enabled(href: &str) -> bool {
  in_list(baked(), href)
}

/// True when any of `hrefs` is in this build.
pub fn any_enabled(hrefs: &[&str]) -> bool {
  hrefs.iter().any(|h| enabled(h))
}

/// The app identifier this build installs under, which names its data folder
/// (`%APPDATA%\<identifier>\singl.db`). Editions bake their own in through
/// `SINGL_APP_IDENTIFIER`, so their MCP servers read the edition's database.
pub fn app_identifier() -> &'static str {
  option_env!("SINGL_APP_IDENTIFIER").map(str::trim).filter(|s| !s.is_empty()).unwrap_or("com.singl.app")
}

/// Pages that work against ThingWorx.
pub const TWX_PAGES: &[&str] = &[
  "/twx-entities",
  "/twx-services",
  "/twx-flow",
  "/twx-migrate",
  "/twx-logs",
  "/twx-server",
  "/twx-import",
  "/twx-access",
  "/twx-deps",
  "/deploy",
  "/automation",
  "/app-tests",
];

/// True when this build has any ThingWorx page.
pub fn twx_in_build() -> bool {
  any_enabled(TWX_PAGES)
}

/// True when the assistant screen `id` (a nav href without its slash; `home`
/// for `/`) is in this build.
pub fn screen_in_build(id: &str) -> bool {
  id == "home" || enabled(&format!("/{id}"))
}

/// The MCP server binaries in singl-core (src/bin/*-mcp.rs). An edition
/// selects them as `mcp:<name>` modules.
pub const MCP_BINARIES: &[&str] = &["twx-mcp", "wc-mcp", "singl-mcp"];

/// False when `command` runs one of singl's own MCP binaries that this build
/// edition left out, so the assistant does not connect to it.
pub fn mcp_command_in_build(command: &str) -> bool {
  mcp_command_in(baked(), command)
}

fn mcp_command_in(list: Option<&str>, command: &str) -> bool {
  let file = command.rsplit(['/', '\\']).next().unwrap_or(command);
  let stem = file.strip_suffix(".exe").or_else(|| file.strip_suffix(".EXE")).unwrap_or(file);
  !MCP_BINARIES.contains(&stem) || in_list(list, &format!("mcp:{stem}"))
}

#[cfg(test)]
mod tests {
  use super::in_list;

  #[test]
  fn full_build_has_everything() {
    assert!(in_list(None, "/wc-api"));
  }

  #[test]
  fn mcp_binaries_follow_the_list() {
    use super::mcp_command_in;
    let list = Some("/,/wc-api,mcp:wc-mcp");
    assert!(mcp_command_in(list, "C:\\x\\wc-mcp.exe"));
    assert!(!mcp_command_in(list, "src-tauri/target/debug/twx-mcp.exe"));
    assert!(mcp_command_in(list, "npx"));
    assert!(mcp_command_in(None, "twx-mcp"));
  }

  #[test]
  fn edition_matches_exact_hrefs() {
    let list = Some("/, /settings,/wc-api");
    assert!(in_list(list, "/wc-api"));
    assert!(in_list(list, "/settings"));
    assert!(!in_list(list, "/wc"));
    assert!(!in_list(list, "/twx-entities"));
  }
}

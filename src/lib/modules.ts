// Build editions. `pnpm release --edition <id>` bakes the edition's module list
// (nav hrefs, comma-separated) into NEXT_PUBLIC_SINGL_MODULES at build time;
// unset means the full app. The Rust side reads the same list as SINGL_MODULES
// (src-tauri/crates/singl-core/src/modules.rs). Modules are the nav items in
// src/components/nav-config.ts, so a new page there is a new module everywhere.

const baked = (process.env.NEXT_PUBLIC_SINGL_MODULES ?? "")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean)

/** Shown in every edition, whatever it selects. */
export const ALWAYS_ON = ["/", "/settings"]

/** The edition's display name; empty for the full app. */
export const editionName = (process.env.NEXT_PUBLIC_SINGL_EDITION ?? "").trim()

/** True for the full app (no module list baked in). */
export const isFullBuild = baked.length === 0

export function moduleEnabled(href: string) {
  return isFullBuild || ALWAYS_ON.includes(href) || baked.includes(href)
}

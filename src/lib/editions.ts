import { Channel, invoke } from "@tauri-apps/api/core"
import type { JobEvent } from "@/lib/jobs"
import { errorMessage } from "@/lib/settings"

// Typed wrappers over src-tauri/src/commands/editions.rs.

export type Edition = {
  id: string
  name: string
  version: string
  productName: string
  identifier: string
  updateDir: string
  /** Nav hrefs built into this edition. */
  modules: string[]
  /** Every nav href that existed at the last save; anything newer is flagged "New". */
  seen: string[]
}

/** An MCP server binary in singl-core (src/bin/*-mcp.rs), found by scanning the checkout. */
export type McpBinary = {
  /** Module id in an edition: `mcp:<name>`. */
  id: string
  name: string
  description: string
}

export type EditionsInfo = {
  root: string
  base: { productName: string; version: string; identifier: string }
  mcpServers: McpBinary[]
  editions: Edition[]
  problems: string[]
}

export type Bump = "" | "bugfix" | "minor" | "major"

export type BuildOptions = {
  root: string
  /** `null` builds the full app. */
  edition: string | null
  bump: Bump
  notes: string
  debug: boolean
  publish: boolean
}

export const detectRoot = () => invoke<string | null>("editions_root_detect")
export const listEditions = (root: string) => invoke<EditionsInfo>("editions_list", { root })
export const saveEdition = (root: string, edition: Edition, previousId: string | null) =>
  invoke<Edition>("editions_save", { root, edition, previousId })
export const deleteEdition = (root: string, id: string) => invoke<void>("editions_delete", { root, id })
export const cancelJob = (id: string) => invoke<boolean>("job_cancel", { id })

/** Runs `pnpm release` and hands each output line to `onLine`. Resolves when the build ends. */
export function buildEdition(opts: BuildOptions, jobId: string, onLine: (line: string) => void) {
  const onEvent = new Channel<JobEvent>()
  onEvent.onmessage = (event) => {
    if (event.type === "log") onLine(event.line)
  }
  return invoke<void>("editions_build", {
    root: opts.root,
    edition: opts.edition,
    bump: opts.bump || null,
    notes: opts.notes,
    debug: opts.debug,
    publish: opts.publish,
    jobId,
    onEvent,
  })
}

// The running build lives here, not in the page, so leaving the page and coming back
// keeps the live log. (The Rust side keeps building either way.)

export type BuildState = {
  jobId: string | null
  /** What is (or was last) built, e.g. "Full app". */
  label: string
  editionId: string | null
  log: string[]
  /** Bumped each time a build ends, so the page can reload editions. */
  finished: number
}

const MAX_LOG = 4000
let state: BuildState = { jobId: null, label: "", editionId: null, log: [], finished: 0 }
const listeners = new Set<() => void>()

function setState(next: Partial<BuildState>) {
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}

export const buildStore = {
  get: () => state,
  subscribe(l: () => void) {
    listeners.add(l)
    return () => void listeners.delete(l)
  },
}

/** Starts a build. Resolves when it ends; rejects with the error if it failed. */
export async function startBuild(opts: BuildOptions, label: string) {
  if (state.jobId) throw new Error("A build is already running.")
  const jobId = crypto.randomUUID()
  setState({ jobId, label, editionId: opts.edition, log: [] })
  const push = (line: string) => {
    const log = state.log.length >= MAX_LOG ? [...state.log.slice(-MAX_LOG + 1), line] : [...state.log, line]
    setState({ log })
  }
  try {
    await buildEdition(opts, jobId, push)
  } catch (err) {
    push(`✖ ${errorMessage(err)}`)
    throw err
  } finally {
    setState({ jobId: null, finished: state.finished + 1 })
  }
}

let attaching = false

/**
 * Picks up a build this page did not start (e.g. after a reload): shows its output so far
 * and follows it until it ends. Safe to call on every mount.
 */
export async function attachBuild() {
  if (state.jobId || attaching) return
  attaching = true
  try {
    const cur = await invoke<{ jobId: string; log: string[] } | null>("editions_build_current")
    if (!cur || state.jobId) return
    setState({ jobId: cur.jobId, label: "release", editionId: null, log: cur.log })
    while (state.jobId === cur.jobId) {
      await new Promise((r) => setTimeout(r, 1000))
      const now = await invoke<{ jobId: string; log: string[] } | null>("editions_build_current")
      if (!now || now.jobId !== cur.jobId) {
        setState({ jobId: null, finished: state.finished + 1 })
        break
      }
      setState({ log: now.log })
    }
  } finally {
    attaching = false
  }
}

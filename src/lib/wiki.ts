import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"

// Typed wrappers over src-tauri/src/commands/wiki.rs (singl-core `wiki`).

export type PageStatus = "clean" | "modified" | "new" | "conflict"

export type PageNode = {
  path: string
  title: string
  id: number | null
  order: number
  status: PageStatus
  children: PageNode[]
}

export type TreeView = {
  wikiUrl: string
  wikiName: string
  folder: string
  syncedAt: number | null
  pages: PageNode[]
  changed: { path: string; status: PageStatus }[]
}

export type Issue = { line: number; severity: "error" | "warning"; message: string }

export type PageView = {
  path: string
  title: string
  id: number | null
  status: PageStatus
  content: string
  published: string | null
  issues: Issue[]
  webUrl: string | null
  file: string
}

export type SyncReport = {
  pages: number
  updated: number
  draftsKept: number
  conflicts: string[]
  orphaned: string[]
  removed: number
  attachments: number
  warnings: string[]
}

export type SyncProgress = { phase: "tree" | "pages" | "attachments"; done: number; total: number }

export type PublishResult = {
  path: string
  id: number | null
  created: boolean
  warnings: Issue[]
  webUrl: string | null
  /** Images uploaded with this publish. */
  attachments: string[]
  /** Images the page links, all confirmed in Azure DevOps. */
  images: number
}

export type ExportReport = { folder: string; pages: number; attachments: number; sync: SyncReport }

export const wikiTree = () => invoke<TreeView>("wiki_tree")
export const wikiSync = () => invoke<SyncReport>("wiki_sync")
export const wikiExport = (folder: string | null, drafts: boolean) => invoke<ExportReport>("wiki_export", { folder, drafts })
export const wikiPage = (path: string) => invoke<PageView>("wiki_page", { path })
export const wikiSave = (path: string, content: string) => invoke<PageView>("wiki_save", { path, content })
export const wikiDiscard = (path: string) => invoke<void>("wiki_discard", { path })
export const wikiCreate = (parent: string, title: string, content: string) =>
  invoke<PageView>("wiki_create", { parent, title, content })
export const wikiPublish = (path: string, force: boolean, comment: string) =>
  invoke<PublishResult>("wiki_publish", { path, force, comment })
export const wikiPublishAll = (force: boolean, comment: string) =>
  invoke<PublishResult[]>("wiki_publish_all", { force, comment })
export const wikiMove = (path: string, newParent: string, newTitle: string) =>
  invoke<string>("wiki_move", { path, newParent, newTitle })
export const wikiDelete = (path: string) => invoke<number>("wiki_delete", { path })
export const wikiOpenUrl = (url: string) => invoke<void>("wiki_open_url", { url })
export const wikiCheck = (content: string) => invoke<Issue[]>("wiki_check", { content })
export const wikiAttachment = (name: string) => invoke<string>("wiki_attachment", { name })
export const wikiAttachmentAdd = (name: string, data: string) => invoke<string>("wiki_attachment_add", { name, data })

export const onWikiSync = (f: (p: SyncProgress) => void) => listen<SyncProgress>("wiki://sync", (e) => f(e.payload))

export const parentOf = (path: string) => {
  const parts = path.split("/").filter(Boolean)
  return parts.length <= 1 ? "/" : `/${parts.slice(0, -1).join("/")}`
}
export const titleOf = (path: string) => path.split("/").filter(Boolean).pop() ?? ""

/** Cached data: URLs for `/.attachments/…` images. */
const attachmentCache = new Map<string, Promise<string>>()
export function attachmentUrl(src: string): Promise<string> | null {
  const m = /^\/?\.attachments\/(.+)$/.exec(src.split(/[?#]/)[0])
  if (!m) return null
  const name = m[1]
  let p = attachmentCache.get(name)
  if (!p) {
    p = wikiAttachment(name)
    p.catch(() => attachmentCache.delete(name))
    attachmentCache.set(name, p)
  }
  return p
}

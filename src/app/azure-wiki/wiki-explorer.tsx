"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import {
  IconArrowBackUp,
  IconBook,
  IconChevronRight,
  IconCloudUpload,
  IconDeviceFloppy,
  IconDotsVertical,
  IconExternalLink,
  IconFileExport,
  IconFilePlus,
  IconGitCompare,
  IconAlertTriangle,
  IconPencil,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
  IconArrowsMove,
  IconX,
  IconMessagePlus,
} from "@tabler/icons-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Spinner } from "@/components/ui/spinner"
import { PathInput } from "@/components/path-input"
import { DiffView } from "@/components/assistant/rich/diff-view"
import { CodeEditor } from "@/app/wc-api/editors"
import { askConfirm } from "@/lib/confirm"
import { useAssistantAction, useAssistantContext } from "@/lib/assistant/context"
import { onAssistantEvent } from "@/lib/assistant/api"
import { setDragPins } from "@/lib/assistant/drag"
import { addPins, type NewPin } from "@/lib/assistant/pins"
import { clipJson } from "@/lib/assistant/pin-utils"
import { errorMessage, getSettings } from "@/lib/settings"
import {
  onWikiSync,
  parentOf,
  titleOf,
  wikiCheck,
  wikiCreate,
  wikiDelete,
  wikiDiscard,
  wikiExport,
  wikiMove,
  wikiOpenUrl,
  wikiPage,
  wikiPublish,
  wikiPublishAll,
  wikiSave,
  wikiSync,
  wikiTree,
  type Issue,
  type PageNode,
  type PageStatus,
  type PageView,
  type SyncProgress,
  type TreeView,
} from "@/lib/wiki"
import { cn } from "@/lib/utils"
import { editorMarkdown, loadMarkdown, useWikiEditor, WikiEditorContent, WikiToolbar } from "./wiki-editor"

const STATUS: Record<PageStatus, { label: string; dot: string; badge: string }> = {
  clean: { label: "Published", dot: "", badge: "bg-muted text-muted-foreground" },
  modified: { label: "Draft", dot: "bg-amber-500", badge: "bg-amber-500/15 text-amber-700 dark:text-amber-400" },
  new: { label: "New draft", dot: "bg-sky-500", badge: "bg-sky-500/15 text-sky-700 dark:text-sky-400" },
  conflict: { label: "Conflict", dot: "bg-destructive", badge: "bg-destructive/15 text-destructive" },
}

type View = "edit" | "changes"

const openExternal = (url: string) => void wikiOpenUrl(url).catch((e) => toast.error(errorMessage(e)))

/** A wiki page as an assistant chat reference (dragged onto the assistant, or "Add to chat"). */
function pagePin(node: { path: string; title: string; status: PageStatus }): NewPin {
  return {
    kind: "wiki-page",
    label: node.title,
    screen: "azure-wiki",
    detail: `${node.path} · ${STATUS[node.status].label}`,
    content: clipJson({
      wikiPage: node.path,
      status: node.status,
      howToRead: "wiki_read_page with this path (published: true for Azure's copy); edit with wiki_edit_page",
    }),
  }
}

function flatPaths(nodes: PageNode[], out: string[] = []) {
  for (const n of nodes) {
    out.push(n.path)
    flatPaths(n.children, out)
  }
  return out
}

function filterTree(nodes: PageNode[], q: string): PageNode[] {
  if (!q) return nodes
  const out: PageNode[] = []
  for (const n of nodes) {
    const kids = filterTree(n.children, q)
    if (n.title.toLowerCase().includes(q) || kids.length) out.push({ ...n, children: kids })
  }
  return out
}

// ---- tree -------------------------------------------------------------------------------

function TreeRow({
  node,
  depth,
  selected,
  expanded,
  forceOpen,
  onToggle,
  onSelect,
  onMenu,
}: {
  node: PageNode
  depth: number
  selected: string
  expanded: Set<string>
  forceOpen: boolean
  onToggle: (path: string) => void
  onSelect: (path: string) => void
  onMenu: (action: "new" | "rename" | "move" | "delete" | "discard", node: PageNode) => void
}) {
  const open = forceOpen || expanded.has(node.path)
  const hasKids = node.children.length > 0
  const st = STATUS[node.status]
  return (
    <>
      <div
        role="treeitem"
        aria-selected={selected === node.path}
        aria-expanded={hasKids ? open : undefined}
        tabIndex={0}
        draggable
        onDragStart={(e) => setDragPins(e, [pagePin(node)])}
        onClick={() => onSelect(node.path)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onSelect(node.path)
          if (e.key === "ArrowRight" && hasKids && !open) onToggle(node.path)
          if (e.key === "ArrowLeft" && hasKids && open) onToggle(node.path)
        }}
        className={cn(
          "group flex h-7 cursor-pointer items-center gap-1 rounded-md pr-1 text-xs outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
          selected === node.path && "bg-accent text-accent-foreground hover:bg-accent",
        )}
        style={{ paddingLeft: 4 + depth * 14 }}
      >
        <button
          type="button"
          tabIndex={-1}
          aria-label={open ? "Collapse" : "Expand"}
          onClick={(e) => {
            e.stopPropagation()
            if (hasKids) onToggle(node.path)
          }}
          className={cn("flex size-4 shrink-0 items-center justify-center text-muted-foreground", !hasKids && "invisible")}
        >
          <IconChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
        </button>
        <span className="min-w-0 flex-1 truncate" title={node.path}>
          {node.title}
        </span>
        {st.dot && <span className={cn("size-1.5 shrink-0 rounded-full", st.dot)} title={st.label} />}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<button type="button" />}
            onClick={(e) => e.stopPropagation()}
            aria-label={`Actions for ${node.title}`}
            className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-background group-hover:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100"
          >
            <IconDotsVertical className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-44">
            <DropdownMenuItem onClick={() => addPins([pagePin(node)])}>
              <IconMessagePlus /> Add to chat
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onMenu("new", node)}>
              <IconFilePlus /> New sub-page
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onMenu("rename", node)}>
              <IconPencil /> Rename
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onMenu("move", node)}>
              <IconArrowsMove /> Move
            </DropdownMenuItem>
            {node.status !== "clean" && (
              <DropdownMenuItem onClick={() => onMenu("discard", node)}>
                <IconArrowBackUp /> Discard draft
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => onMenu("delete", node)}>
              <IconTrash /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open &&
        node.children.map((c) => (
          <TreeRow
            key={c.path}
            node={c}
            depth={depth + 1}
            selected={selected}
            expanded={expanded}
            forceOpen={forceOpen}
            onToggle={onToggle}
            onSelect={onSelect}
            onMenu={onMenu}
          />
        ))}
    </>
  )
}

// ---- dialogs ------------------------------------------------------------------------------

type PageDialog =
  | { kind: "new"; parent: string }
  | { kind: "rename"; path: string }
  | { kind: "move"; path: string }

function PageDialogView({
  dialog,
  allPaths,
  onClose,
  onDone,
}: {
  dialog: PageDialog | null
  allPaths: string[]
  onClose: () => void
  onDone: (path: string) => void
}) {
  const [title, setTitle] = useState("")
  const [parent, setParent] = useState("/")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!dialog) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTitle(dialog.kind === "new" ? "" : titleOf(dialog.path))
    setParent(dialog.kind === "new" ? dialog.parent : parentOf(dialog.path))
  }, [dialog])
  if (!dialog) return null
  const heading = dialog.kind === "new" ? "New page" : dialog.kind === "rename" ? "Rename page" : "Move page"
  const self = dialog.kind === "new" ? null : dialog.path
  const parents = ["/", ...allPaths.filter((p) => !self || (p !== self && !p.startsWith(`${self}/`)))]
  const bad = !title.trim() ? "Enter a title." : /[/\\#]/.test(title) ? "A title can't contain / \\ or #." : /^\.|\.$/.test(title.trim()) ? "A title can't start or end with a period." : ""

  const submit = async () => {
    if (bad || busy) return
    setBusy(true)
    try {
      if (dialog.kind === "new") {
        const page = await wikiCreate(parent, title.trim(), "")
        onDone(page.path)
      } else {
        const np = await wikiMove(dialog.path, parent, title.trim())
        onDone(np)
      }
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          {dialog.kind !== "rename" && (
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs">Parent page</Label>
              <NativeSelect value={parent} onChange={(e) => setParent(e.target.value)} className="w-full">
                {parents.map((p) => (
                  <NativeSelectOption key={p} value={p}>
                    {p === "/" ? "(top level)" : p}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs">Title</Label>
            <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} className="h-8 text-xs" />
            {title && bad && <p className="text-[11px] text-destructive">{bad}</p>}
          </div>
          {dialog.kind === "new" ? (
            <p className="text-[11px] text-muted-foreground">The page is created as a local draft. It reaches Azure DevOps when you publish it.</p>
          ) : (
            <p className="text-[11px] text-muted-foreground">A published page {dialog.kind === "move" ? "moves" : "is renamed"} in Azure DevOps right away, with its sub-pages.</p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!!bad || busy}>
              {busy && <Spinner />} {dialog.kind === "new" ? "Create draft" : dialog.kind === "rename" ? "Rename" : "Move"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function IssuesList({ issues, onJump }: { issues: Issue[]; onJump?: (line: number) => void }) {
  if (!issues.length) return null
  return (
    <ul className="flex flex-col gap-1">
      {issues.map((i, k) => (
        <li key={k} className="flex gap-2 text-xs">
          <IconAlertTriangle className={cn("mt-0.5 size-3.5 shrink-0", i.severity === "error" ? "text-destructive" : "text-amber-500")} />
          <span>
            <button type="button" className="font-mono text-muted-foreground hover:underline" onClick={() => onJump?.(i.line)}>
              Line {i.line}
            </button>{" "}
            {i.message}
          </span>
        </li>
      ))}
    </ul>
  )
}

function PublishDialog({
  target,
  onClose,
  onPublished,
}: {
  /** One page (its current markdown already saved), or every unpublished page. */
  target: { page: PageView } | { all: { path: string; status: PageStatus }[] } | null
  onClose: () => void
  onPublished: () => void
}) {
  const [comment, setComment] = useState("")
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setComment("")
    setForce(false)
  }, [target])
  if (!target) return null
  const page = "page" in target ? target.page : null
  const all = "all" in target ? target.all : null
  const conflict = page ? page.status === "conflict" : !!all?.some((p) => p.status === "conflict")
  const errors = page ? page.issues.filter((i) => i.severity === "error") : []

  const go = async () => {
    setBusy(true)
    try {
      if (page) {
        const r = await wikiPublish(page.path, force, comment.trim())
        const up = r.attachments.length ? `, ${r.attachments.length} uploaded` : ""
        const imgs = r.images ? ` · ${r.images}/${r.images} images in Azure${up}` : ""
        toast.success(r.created ? `Created ${r.path} in Azure DevOps${imgs}` : `Published ${r.path}${imgs}`)
      } else {
        const r = await wikiPublishAll(force, comment.trim())
        toast.success(`Published ${r.length} page${r.length === 1 ? "" : "s"}`)
      }
      onPublished()
      onClose()
    } catch (e) {
      toast.error(errorMessage(e))
      onPublished()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{page ? `Publish “${page.title}” to Azure DevOps` : `Publish ${all!.length} pages to Azure DevOps`}</DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          {page ? (
            page.published == null ? (
              <p className="text-xs text-muted-foreground">This page is new: it will be created at {page.path}.</p>
            ) : (
              <DiffView original={page.published} modified={page.content} path={page.file} maxHeight="22rem" />
            )
          ) : (
            <ul className="flex flex-col gap-1 text-xs">
              {all!.map((p) => (
                <li key={p.path} className="flex items-center gap-2">
                  <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", STATUS[p.status].badge)}>{STATUS[p.status].label}</span>
                  <span className="truncate">{p.path}</span>
                </li>
              ))}
            </ul>
          )}
          {page && page.issues.length > 0 && (
            <div className="rounded-md border p-2">
              <p className="mb-1 text-xs font-medium">Markdown check</p>
              <IssuesList issues={page.issues} />
            </div>
          )}
          {conflict && (
            <label className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs">
              <Checkbox checked={force} onCheckedChange={(v) => setForce(!!v)} className="mt-0.5" />
              <span>
                Someone changed {page ? "this page" : "some of these pages"} in Azure DevOps after the draft was started. The diff shows
                what publishing replaces. Overwrite Azure&apos;s version?
              </span>
            </label>
          )}
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs">Revision comment (optional)</Label>
            <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="What changed" className="h-8 text-xs" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void go()} disabled={busy || errors.length > 0 || (conflict && !force)}>
            {busy ? <Spinner /> : <IconCloudUpload />} Publish
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ExportDialog({ open, onClose, defaultFolder }: { open: boolean; onClose: () => void; defaultFolder: string }) {
  const [where, setWhere] = useState<"workspace" | "folder">("workspace")
  const [folder, setFolder] = useState("")
  const [drafts, setDrafts] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!open) return null
  const go = async () => {
    setBusy(true)
    try {
      const r = await wikiExport(where === "folder" ? folder : null, drafts)
      toast.success(`Exported ${r.pages} pages and ${r.attachments} attachments to ${r.folder}`)
      onClose()
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Export the wiki</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3 text-xs">
          <p className="text-muted-foreground">
            Downloads every page first, then writes them in Azure&apos;s layout: <code>Parent.md</code>, <code>Parent/Child.md</code>,{" "}
            <code>.order</code> files and <code>.attachments/</code>.
          </p>
          <label className="flex items-center gap-2">
            <input type="radio" checked={where === "workspace"} onChange={() => setWhere("workspace")} />
            Workspace folder <span className="truncate font-mono text-muted-foreground">{defaultFolder}</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={where === "folder"} onChange={() => setWhere("folder")} />
            Another folder
          </label>
          {where === "folder" && (
            <PathInput directory value={folder} onChange={(e) => setFolder(e.target.value)} onPick={setFolder} placeholder="C:\\path\\to\\folder" />
          )}
          <label className="flex items-center gap-2">
            <Checkbox checked={drafts} onCheckedChange={(v) => setDrafts(!!v)} />
            Include my unpublished drafts (instead of Azure&apos;s copies)
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={() => void go()} disabled={busy || (where === "folder" && !folder.trim())}>
            {busy ? <Spinner /> : <IconFileExport />} Export
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---- page -----------------------------------------------------------------------------------

type Stashed = { page: PageView; markdown: string; source: string | null; dirty: boolean }
const TABS_KEY = "singl.azureWiki.tabs"

function TabBar({
  tabs,
  active,
  dirty,
  node,
  onOpen,
  onClose,
}: {
  tabs: string[]
  active: string
  dirty: (path: string) => boolean
  node: (path: string) => PageNode | undefined
  onOpen: (path: string) => void
  onClose: (paths: string[]) => void
}) {
  return (
    <div role="tablist" className="flex shrink-0 items-stretch overflow-x-auto border-b bg-muted/20 select-none">
      {tabs.map((path) => {
        const on = path === active
        const n = node(path)
        const changed = dirty(path)
        return (
          <div
            key={path}
            role="tab"
            tabIndex={0}
            aria-selected={on}
            title={path}
            draggable
            onDragStart={(e) => n && setDragPins(e, [pagePin(n)])}
            onClick={() => onOpen(path)}
            onKeyDown={(e) => e.key === "Enter" && onOpen(path)}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault()
                onClose([path])
              }
            }}
            className={cn(
              "group/tab flex max-w-56 cursor-pointer items-center gap-1.5 border-t-2 border-r px-3 py-1.5 text-xs whitespace-nowrap transition-colors",
              on ? "border-t-primary bg-background font-medium text-foreground" : "border-t-transparent text-muted-foreground hover:bg-muted/40 hover:text-foreground",
            )}
          >
            <IconBook className="size-3.5 shrink-0" />
            <span className="truncate">{titleOf(path)}</span>
            {n && n.status !== "clean" && !changed && <span className={cn("size-1.5 shrink-0 rounded-full", STATUS[n.status].dot)} />}
            <button
              type="button"
              aria-label={`Close ${titleOf(path)}`}
              title={changed ? "Unsaved changes. Close" : "Close (middle-click)"}
              onClick={(e) => {
                e.stopPropagation()
                onClose([path])
              }}
              className="ml-0.5 grid size-4 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {changed ? (
                <>
                  <span className="size-2 rounded-full bg-foreground/70 group-hover/tab:hidden" />
                  <IconX className="hidden size-3.5 group-hover/tab:block" />
                </>
              ) : (
                <IconX className="size-3.5 opacity-60 group-hover/tab:opacity-100" />
              )}
            </button>
          </div>
        )
      })}
      <div className="ml-auto flex shrink-0 items-center pr-1">
        <Button
          variant="ghost"
          size="xs"
          className="h-6 px-2 text-xs text-muted-foreground"
          title="Close the other tabs"
          disabled={tabs.length < 2}
          onClick={() => onClose(tabs.filter((t) => t !== active))}
        >
          Close others
        </Button>
        <Button variant="ghost" size="xs" className="h-6 px-2 text-xs text-muted-foreground" title="Close every tab" onClick={() => onClose(tabs)}>
          Close all
        </Button>
      </div>
    </div>
  )
}

export function WikiExplorer() {
  const router = useRouter()
  const search = useSearchParams()
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [tree, setTree] = useState<TreeView | null>(null)
  const [treeError, setTreeError] = useState("")
  const [syncing, setSyncing] = useState<SyncProgress | null>(null)
  const [filter, setFilter] = useState("")
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState("")
  const [page, setPage] = useState<PageView | null>(null)
  const [loadingPage, setLoadingPage] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [source, setSource] = useState<string | null>(null)
  const [view, setView] = useState<View>("edit")
  const [issues, setIssues] = useState<Issue[]>([])
  const [staleByAssistant, setStaleByAssistant] = useState(false)
  const [dialog, setDialog] = useState<PageDialog | null>(null)
  const [publish, setPublish] = useState<{ page: PageView } | { all: { path: string; status: PageStatus }[] } | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  // Open pages, like the code explorer's tabs. Unsaved edits of a tab in the
  // background wait in `stash` until it is shown again.
  const [tabs, setTabs] = useState<string[]>([])
  const [dirtyTabs, setDirtyTabs] = useState<Set<string>>(() => new Set())
  const stash = useRef(new Map<string, Stashed>())
  const tabsRef = useRef<string[]>([])

  const editor = useWikiEditor({ onDirty: () => setDirty(true), editable: true })
  const pageRef = useRef<PageView | null>(null)
  const dirtyRef = useRef(false)
  const sourceRef = useRef<string | null>(null)
  useEffect(() => {
    pageRef.current = page
    dirtyRef.current = dirty
    sourceRef.current = source
    tabsRef.current = tabs
  })

  const loadTree = useCallback(async () => {
    try {
      const t = await wikiTree()
      setTree(t)
      setTreeError("")
      return t
    } catch (e) {
      setTreeError(errorMessage(e))
      return null
    }
  }, [])

  /** The page's markdown as it is now (unsaved edits included). Unchanged pages keep their exact text. */
  const currentMarkdown = useCallback(() => {
    if (sourceRef.current != null) return sourceRef.current
    if (!pageRef.current) return ""
    if (!dirtyRef.current || !editor) return pageRef.current.content
    return editorMarkdown(editor)
  }, [editor])

  const showPage = useCallback(
    (p: PageView) => {
      setPage(p)
      setIssues(p.issues)
      setDirty(false)
      setStaleByAssistant(false)
      if (sourceRef.current != null) setSource(p.content)
      if (editor) loadMarkdown(editor, p.content)
    },
    [editor],
  )

  const syncDirtyTabs = useCallback(() => setDirtyTabs(new Set(stash.current.keys())), [])

  /** Unsaved edits of the shown page (rich text or markdown source), if any. */
  const unsaved = useCallback((): Stashed | null => {
    const cur = pageRef.current
    if (!cur) return null
    const src = sourceRef.current
    if (!dirtyRef.current && (src == null || src === cur.content)) return null
    return { page: cur, markdown: currentMarkdown(), source: src, dirty: dirtyRef.current }
  }, [currentMarkdown])

  const openPage = useCallback(
    async (path: string, opts: { force?: boolean } = {}) => {
      const cur = pageRef.current
      if (cur?.path === path && !opts.force) return true
      // The page being left keeps its unsaved edits in its tab.
      if (cur && cur.path !== path) {
        const u = unsaved()
        if (u) stash.current.set(cur.path, u)
        else stash.current.delete(cur.path)
      }
      if (opts.force) stash.current.delete(path)
      setTabs((t) => (t.includes(path) ? t : [...t, path]))
      setSelected(path)
      // Open its ancestors in the tree.
      setExpanded((s) => {
        const n = new Set(s)
        const parts = path.split("/").filter(Boolean)
        for (let i = 1; i < parts.length; i++) n.add(`/${parts.slice(0, i).join("/")}`)
        return n
      })
      setView("edit")
      const kept = stash.current.get(path)
      if (kept && editor) {
        stash.current.delete(path)
        syncDirtyTabs()
        setPage(kept.page)
        setStaleByAssistant(false)
        setSource(kept.source)
        loadMarkdown(editor, kept.source ?? kept.markdown)
        setDirty(kept.dirty)
        pageRef.current = kept.page
        dirtyRef.current = kept.dirty
        sourceRef.current = kept.source
        void wikiCheck(kept.markdown).then(setIssues).catch(() => {})
        return true
      }
      syncDirtyTabs()
      setLoadingPage(true)
      try {
        const p = await wikiPage(path)
        showPage(p)
        pageRef.current = p
        dirtyRef.current = false
        return true
      } catch (e) {
        toast.error(errorMessage(e))
        setTabs((t) => t.filter((x) => x !== path))
        return false
      } finally {
        setLoadingPage(false)
      }
    },
    [showPage, unsaved, syncDirtyTabs, editor],
  )

  /** Closes the tabs of the pages `gone` matches; the shown one switches to a neighbour. */
  const forgetPages = useCallback(
    (gone: (path: string) => boolean) => {
      const list = tabsRef.current
      const next = list.filter((p) => !gone(p))
      for (const p of [...stash.current.keys()]) if (gone(p)) stash.current.delete(p)
      syncDirtyTabs()
      setTabs(next)
      tabsRef.current = next
      const cur = pageRef.current
      if (!cur || !gone(cur.path)) return
      const at = list.indexOf(cur.path)
      const neighbour = next[at] ?? next[at - 1] ?? next.at(-1)
      pageRef.current = null
      dirtyRef.current = false
      sourceRef.current = null
      setDirty(false)
      if (neighbour) void openPage(neighbour)
      else {
        setPage(null)
        setSelected("")
        setSource(null)
      }
    },
    [openPage, syncDirtyTabs],
  )

  const closeTabs = useCallback(
    async (paths: string[]) => {
      const curPath = pageRef.current?.path
      const lost = paths.filter((p) => (p === curPath ? !!unsaved() : stash.current.has(p)))
      if (lost.length) {
        const msg =
          lost.length === 1
            ? `“${titleOf(lost[0])}” has unsaved changes. Close it and throw them away?`
            : `${lost.length} pages have unsaved changes. Close them and throw the changes away?`
        if (!(await askConfirm(msg, "Unsaved changes"))) return
      }
      const set = new Set(paths)
      forgetPages((p) => set.has(p))
    },
    [unsaved, forgetPages],
  )

  // ?page=/Path opens a page (the assistant's navigate uses it).
  const wanted = search.get("page")
  useEffect(() => {
    if (wanted && editor && wanted !== pageRef.current?.path) void openPage(wanted)
  }, [wanted, editor, openPage])

  // ?id=1306 opens a page by its Azure DevOps id (wiki links in chat use it).
  const wantedId = Number(search.get("id") ?? "")
  useEffect(() => {
    if (!wantedId || !editor || !tree) return
    const find = (nodes: PageNode[]): PageNode | null => {
      for (const n of nodes) {
        if (n.id === wantedId) return n
        const hit = find(n.children)
        if (hit) return hit
      }
      return null
    }
    const node = find(tree.pages)
    router.replace("/azure-wiki")
    if (!node) toast.error(`Page ${wantedId} is not in the local copy of the wiki. Sync, then try again.`)
    else if (node.path !== pageRef.current?.path) void openPage(node.path)
  }, [wantedId, editor, tree, openPage, router])

  // Sync progress.
  useEffect(() => {
    let un: (() => void) | undefined
    void onWikiSync((p) => setSyncing(p)).then((f) => (un = f))
    return () => un?.()
  }, [])

  // Recheck the markdown as the user types (debounced).
  useEffect(() => {
    if (!page || !dirty) return
    const t = setTimeout(() => {
      void wikiCheck(currentMarkdown()).then(setIssues).catch(() => {})
    }, 800)
    return () => clearTimeout(t)
  })

  const doSync = useCallback(async () => {
    setSyncing({ phase: "tree", done: 0, total: 0 })
    try {
      const r = await wikiSync()
      const bits = [`${r.pages} pages`]
      if (r.updated) bits.push(`${r.updated} updated`)
      if (r.draftsKept) bits.push(`${r.draftsKept} drafts kept`)
      if (r.attachments) bits.push(`${r.attachments} attachments`)
      toast.success(`Synced: ${bits.join(", ")}`)
      if (r.conflicts.length) toast.warning(`Changed in Azure while you had drafts: ${r.conflicts.join(", ")}`)
      if (r.orphaned.length) toast.warning(`Deleted in Azure, kept as new drafts: ${r.orphaned.join(", ")}`)
      if (r.warnings.length)
        toast.warning(`${r.warnings.length} attachment${r.warnings.length === 1 ? "" : "s"} could not be downloaded`, {
          description: r.warnings
            .slice(0, 3)
            .map((w) => w.split(":")[0])
            .join(" · "),
        })
      await loadTree()
      const cur = pageRef.current
      if (cur && !dirtyRef.current) await openPage(cur.path, { force: true }).catch(() => {})
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setSyncing(null)
    }
  }, [loadTree, openPage])

  // Settings, then the tree; a first visit downloads the wiki.
  useEffect(() => {
    let live = true
    void (async () => {
      const s = await getSettings().catch(() => null)
      if (!live) return
      const ok = !!s?.azureWikiUrl && !!s?.hasAzurePatToken && !!s?.workspaceRoot
      setConfigured(ok)
      if (!ok) return
      const t = await loadTree()
      if (live && t && !t.syncedAt) void doSync()
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const save = useCallback(async () => {
    const p = pageRef.current
    if (!p) return null
    setSaving(true)
    try {
      const saved = await wikiSave(p.path, currentMarkdown())
      setPage(saved)
      setIssues(saved.issues)
      setDirty(false)
      setStaleByAssistant(false)
      void loadTree()
      return saved
    } catch (e) {
      toast.error(errorMessage(e))
      return null
    } finally {
      setSaving(false)
    }
  }, [currentMarkdown, loadTree])

  // Ctrl+S saves the draft.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault()
        if (pageRef.current && (dirtyRef.current || sourceRef.current != null)) void save()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [save])

  const startPublish = async () => {
    let p = pageRef.current
    if (!p) return
    if (dirtyRef.current || (sourceRef.current != null && sourceRef.current !== p.content)) {
      p = await save()
      if (!p) return
    }
    if (p.status === "clean") {
      // No text changes: still upload any image the page uses that Azure lacks.
      try {
        const r = await wikiPublish(p.path, false, "")
        toast.success(`Uploaded ${r.attachments.length} missing image${r.attachments.length === 1 ? "" : "s"} · ${r.images}/${r.images} images in Azure`)
      } catch (e) {
        toast.info(errorMessage(e))
      }
      return
    }
    setPublish({ page: p })
  }

  const discard = async (path: string) => {
    const isNew = tree?.changed.find((c) => c.path === path)?.status === "new"
    const msg = isNew ? `Delete the new page “${titleOf(path)}” and its draft sub-pages? It was never published.` : `Throw away your changes to “${titleOf(path)}” and go back to Azure's version?`
    if (!(await askConfirm(msg, "Discard draft"))) return
    try {
      await wikiDiscard(path)
      await loadTree()
      if (pageRef.current?.path === path) {
        if (isNew) forgetPages((p) => p === path || p.startsWith(`${path}/`))
        else await openPage(path, { force: true })
      }
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  const onMenu = async (action: "new" | "rename" | "move" | "delete" | "discard", node: PageNode) => {
    if (action === "new") setDialog({ kind: "new", parent: node.path })
    else if (action === "rename") setDialog({ kind: "rename", path: node.path })
    else if (action === "move") setDialog({ kind: "move", path: node.path })
    else if (action === "discard") void discard(node.path)
    else if (action === "delete") {
      const n = flatPaths([node]).length
      const where = node.status === "new" ? "" : " from Azure DevOps"
      if (!(await askConfirm(`Delete “${node.title}”${n > 1 ? ` and its ${n - 1} sub-page(s)` : ""}${where}? This can't be undone here.`, "Delete page"))) return
      try {
        await wikiDelete(node.path)
        toast.success(`Deleted ${node.title}`)
        forgetPages((p) => p === node.path || p.startsWith(`${node.path}/`))
        await loadTree()
      } catch (e) {
        toast.error(errorMessage(e))
      }
    }
  }

  const toggleSource = () => {
    if (!page) return
    if (source == null) {
      setSource(currentMarkdown())
    } else {
      const md = source
      if (editor) loadMarkdown(editor, md)
      setSource(null)
      // Back in rich text, the markdown text is the one typed in the source view.
      if (md !== page.content) {
        setPage({ ...page, content: md })
        setDirty(true)
        // The editor form of `md` is what saves from now on.
      }
    }
  }

  // Assistant: wiki tools changed files → refresh the tree and the open page.
  useEffect(() => {
    const calls = new Set<string>()
    let un: (() => void) | undefined
    void onAssistantEvent((e) => {
      if (e.type === "toolCall") {
        const input = (e as { input?: { name?: string } }).input
        if (e.name.startsWith("wiki_") || (e.name === "tools_call" && String(input?.name ?? "").startsWith("wiki_"))) calls.add(e.callId)
      } else if (e.type === "toolResult" && calls.has(e.callId)) {
        calls.delete(e.callId)
        void loadTree()
        const cur = pageRef.current
        if (!cur) return
        void wikiPage(cur.path)
          .then((fresh) => {
            if (fresh.content === cur.content && fresh.status === cur.status) return
            if (dirtyRef.current) setStaleByAssistant(true)
            else showPage(fresh)
          })
          .catch(() => {
            // The page was moved or deleted.
            forgetPages((p) => p === cur.path)
          })
      }
    }).then((f) => (un = f))
    return () => un?.()
  }, [loadTree, showPage, forgetPages])

  // Tabs of pages no longer in the wiki (renamed, moved, deleted) close.
  useEffect(() => {
    if (!tree) return
    const all = new Set(flatPaths(tree.pages))
    const gone = tabsRef.current.filter((p) => !all.has(p) && p !== pageRef.current?.path)
    if (gone.length) forgetPages((p) => gone.includes(p))
  }, [tree, page?.path, forgetPages])

  // Open tabs come back next time.
  const restored = useRef(false)
  useEffect(() => {
    if (restored.current || !tree || !editor) return
    restored.current = true
    if (wanted || wantedId) return
    try {
      const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? "null") as { tabs?: string[]; active?: string } | null
      const all = new Set(flatPaths(tree.pages))
      const list = (saved?.tabs ?? []).filter((p) => all.has(p))
      if (!list.length) return
      tabsRef.current = list
      // After this render: the restored tabs, then the active one opens.
      void Promise.resolve().then(() => {
        setTabs(list)
        return openPage(saved?.active && list.includes(saved.active) ? saved.active : list[0])
      })
    } catch {}
  }, [tree, editor, openPage, wanted, wantedId])
  useEffect(() => {
    if (!restored.current) return
    try {
      localStorage.setItem(TABS_KEY, JSON.stringify({ tabs, active: page?.path }))
    } catch {}
  }, [tabs, page?.path])

  const selectionText = useEditorSelection(editor)
  useAssistantContext({
    screen: "azure-wiki",
    title: "Azure Wiki",
    summary: page ? page.path : undefined,
    data: {
      wiki: tree ? { name: tree.wikiName, url: tree.wikiUrl, unpublished: tree.changed } : null,
      openPage: page
        ? { path: page.path, status: page.status, unsavedEdits: dirty, mode: source != null ? "markdown" : "rich-text", webUrl: page.webUrl }
        : null,
    },
    selection: selectionText ? { text: selectionText } : undefined,
  })
  useAssistantAction(
    "open_page",
    { description: "Open a wiki page in the editor.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    async (args) => {
      const ok = await openPage(String((args as { path?: string }).path ?? ""))
      return ok ? "Opened." : "Not opened."
    },
  )
  useAssistantAction(
    "editor_get_markdown",
    { description: "The open page's markdown exactly as in the editor now, unsaved edits included." },
    () => (pageRef.current ? { path: pageRef.current.path, unsavedEdits: dirtyRef.current, markdown: currentMarkdown() } : "No page is open."),
  )
  useAssistantAction(
    "editor_set_markdown",
    {
      description:
        "Replace the open page's content in the editor with markdown (Azure DevOps wiki syntax). With save: true it is also saved as the local draft. Never publishes.",
      inputSchema: { type: "object", properties: { markdown: { type: "string" }, save: { type: "boolean" } }, required: ["markdown"] },
      risk: "write",
    },
    async (args) => {
      const { markdown, save: andSave } = args as { markdown?: string; save?: boolean }
      if (!pageRef.current || !editor) return "No page is open."
      const md = String(markdown ?? "")
      if (sourceRef.current != null) setSource(md)
      else loadMarkdown(editor, md)
      setPage({ ...pageRef.current, content: md })
      setDirty(true)
      dirtyRef.current = true
      sourceRef.current = sourceRef.current != null ? md : null
      if (andSave) {
        const saved = await wikiSave(pageRef.current.path, md)
        setPage(saved)
        setIssues(saved.issues)
        setDirty(false)
        void loadTree()
        return { saved: true, status: saved.status, issues: saved.issues }
      }
      return { saved: false, issues: await wikiCheck(md) }
    },
  )
  useAssistantAction(
    "editor_insert_markdown",
    {
      description: "Insert markdown at the cursor in the open page (replacing the selected text, if any). Not saved until the user saves.",
      inputSchema: { type: "object", properties: { markdown: { type: "string" } }, required: ["markdown"] },
      risk: "write",
    },
    (args) => {
      if (!editor || !pageRef.current) return "No page is open."
      if (sourceRef.current != null) return "The page is in markdown source mode; use editor_set_markdown."
      editor.chain().focus().insertContent(String((args as { markdown?: string }).markdown ?? ""), { contentType: "markdown" }).run()
      setDirty(true)
      return "Inserted."
    },
  )
  useAssistantAction(
    "save_draft",
    { description: "Save the open page's editor content as its local draft (does not publish).", risk: "write" },
    async () => {
      const saved = await save()
      return saved ? { status: saved.status, issues: saved.issues } : "Nothing saved."
    },
  )

  const allPaths = useMemo(() => (tree ? flatPaths(tree.pages) : []), [tree])
  const q = filter.trim().toLowerCase()
  const shown = useMemo(() => (tree ? filterTree(tree.pages, q) : []), [tree, q])
  const nodes = useMemo(() => {
    const m = new Map<string, PageNode>()
    const walk = (ns: PageNode[]) => {
      for (const n of ns) {
        m.set(n.path, n)
        walk(n.children)
      }
    }
    if (tree) walk(tree.pages)
    return m
  }, [tree])

  if (configured === null) return null
  if (!configured) {
    return (
      <div className="p-8">
        <div className="max-w-xl rounded-xl border bg-card p-5 text-xs">
          <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <IconBook className="size-4" /> Connect your Azure DevOps wiki
          </div>
          <p className="text-muted-foreground">
            In Settings, set a workspace folder (drafts are kept there), your Azure DevOps PAT (with <b>Wiki: Read &amp; write</b>), and the wiki&apos;s URL,
            e.g. <code className="font-mono">https://dev.azure.com/org/project/_wiki/wikis/project.wiki</code>.
          </p>
          <Button size="sm" className="mt-3" nativeButton={false} render={<Link href="/settings" />}>
            <IconSettings /> Open Settings
          </Button>
        </div>
      </div>
    )
  }

  const st = page ? STATUS[dirty ? (page.status === "new" ? "new" : "modified") : page.status] : null
  const progressLabel = syncing
    ? syncing.phase === "tree"
      ? "Reading page tree…"
      : syncing.phase === "pages"
        ? `Downloading pages ${syncing.done}/${syncing.total}`
        : syncing.total
          ? `Attachments ${syncing.done}/${syncing.total}`
          : "Checking attachments…"
    : ""
  const crumbs = page ? page.path.split("/").filter(Boolean) : []

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* header */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <IconBook className="size-4 text-muted-foreground" />
        <span className="truncate text-sm font-semibold">{tree?.wikiName ?? "Azure Wiki"}</span>
        {tree?.syncedAt ? (
          <span className="hidden text-[11px] text-muted-foreground md:inline">synced {new Date(tree.syncedAt * 1000).toLocaleString()}</span>
        ) : null}
        <div className="flex-1" />
        {syncing && (
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Spinner className="size-3" /> {progressLabel}
          </span>
        )}
        <Button variant="outline" size="sm" onClick={() => void doSync()} disabled={!!syncing} title="Download every page from Azure DevOps (drafts are kept)">
          <IconRefresh /> Sync
        </Button>
        <Button variant="outline" size="sm" onClick={() => setExportOpen(true)} disabled={!!syncing}>
          <IconFileExport /> Export
        </Button>
        <Button
          size="sm"
          disabled={!tree?.changed.length || !!syncing}
          onClick={async () => {
            if (dirtyRef.current && !(await save())) return
            const t = await loadTree()
            if (t?.changed.length) setPublish({ all: t.changed })
          }}
          title="Publish every page with unpublished changes"
        >
          <IconCloudUpload /> Publish all{tree?.changed.length ? ` (${tree.changed.length})` : ""}
        </Button>
        {tree?.wikiUrl && (
          <Button variant="ghost" size="icon-sm" title="Open the wiki in Azure DevOps" onClick={() => openExternal(tree.wikiUrl)}>
            <IconExternalLink />
          </Button>
        )}
      </div>

      <ResizablePanelGroup id="azure-wiki" className="min-h-0 flex-1">
        <ResizablePanel id="tree" defaultSize="300px" minSize="200px" maxSize="560px" groupResizeBehavior="preserve-pixel-size" className="flex flex-col border-r">
          <div className="flex items-center gap-1 border-b p-2">
            <div className="relative min-w-0 flex-1">
              <IconSearch className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter pages" className="h-7 pl-7 text-xs" />
              {filter && (
                <button type="button" aria-label="Clear filter" className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground" onClick={() => setFilter("")}>
                  <IconX className="size-3.5" />
                </button>
              )}
            </div>
            <Button variant="ghost" size="icon-sm" title="New top-level page" onClick={() => setDialog({ kind: "new", parent: "/" })}>
              <IconFilePlus />
            </Button>
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <div role="tree" className="p-1.5">
              {treeError ? (
                <p className="p-2 text-xs text-destructive">{treeError}</p>
              ) : !tree ? (
                <div className="flex items-center gap-2 p-2 text-xs text-muted-foreground">
                  <Spinner className="size-3" /> Loading…
                </div>
              ) : shown.length === 0 ? (
                <p className="p-2 text-xs text-muted-foreground">{q ? "No pages match." : syncing ? "Downloading the wiki…" : "No pages yet. Sync to download the wiki."}</p>
              ) : (
                shown.map((n) => (
                  <TreeRow
                    key={n.path}
                    node={n}
                    depth={0}
                    selected={selected}
                    expanded={expanded}
                    forceOpen={!!q}
                    onToggle={(p) =>
                      setExpanded((s) => {
                        const x = new Set(s)
                        if (x.has(p)) x.delete(p)
                        else x.add(p)
                        return x
                      })
                    }
                    onSelect={(p) => {
                      if (p !== pageRef.current?.path) void openPage(p)
                    }}
                    onMenu={(a, n2) => void onMenu(a, n2)}
                  />
                ))
              )}
            </div>
          </ScrollArea>
          {tree && tree.changed.length > 0 && (
            <div className="border-t p-2 text-[11px] text-muted-foreground">
              {tree.changed.length} unpublished page{tree.changed.length === 1 ? "" : "s"}
            </div>
          )}
        </ResizablePanel>
        <ResizableHandle />
        <ResizablePanel id="page" className="flex min-w-0 flex-col">
          {tabs.length > 0 && (
            <TabBar
              tabs={tabs}
              active={page?.path ?? selected}
              dirty={(p) => (p === page?.path ? dirty || (source != null && source !== page.content) : dirtyTabs.has(p))}
              node={(p) => nodes.get(p)}
              onOpen={(p) => void openPage(p)}
              onClose={(p) => void closeTabs(p)}
            />
          )}
          {!page ? (
            <div className="flex flex-1 items-center justify-center p-8 text-xs text-muted-foreground">
              {loadingPage ? <Spinner className="size-4" /> : "Pick a page in the tree to view and edit it."}
            </div>
          ) : (
            <>
              <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
                <nav aria-label="Page path" className="flex min-w-0 flex-1 items-center gap-1 text-xs">
                  {crumbs.map((c, i) => {
                    const path = `/${crumbs.slice(0, i + 1).join("/")}`
                    const last = i === crumbs.length - 1
                    return (
                      <span key={path} className="flex min-w-0 items-center gap-1">
                        {i > 0 && <IconChevronRight className="size-3 shrink-0 text-muted-foreground" />}
                        {last ? (
                          <span
                            className="cursor-grab truncate font-semibold"
                            draggable
                            onDragStart={(e) => setDragPins(e, [pagePin({ path: page.path, title: page.title, status: page.status })])}
                            title="Drag onto the assistant to add this page to the chat"
                          >
                            {c}
                          </span>
                        ) : (
                          <button type="button" className="truncate text-muted-foreground hover:text-foreground hover:underline" onClick={() => void openPage(path)}>
                            {c}
                          </button>
                        )}
                      </span>
                    )
                  })}
                  {st && <span className={cn("ml-2 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium", st.badge)}>{dirty ? "Unsaved" : st.label}</span>}
                </nav>
                {page.published != null && page.status !== "clean" && (
                  <Button variant={view === "changes" ? "secondary" : "ghost"} size="sm" onClick={() => setView(view === "changes" ? "edit" : "changes")}>
                    <IconGitCompare /> Changes
                  </Button>
                )}
                {page.status !== "clean" && (
                  <Button variant="ghost" size="sm" onClick={() => void discard(page.path)}>
                    <IconArrowBackUp /> Discard
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => void save()} disabled={saving || (!dirty && (source == null || source === page.content))} title="Save as a local draft (Ctrl+S)">
                  {saving ? <Spinner /> : <IconDeviceFloppy />} Save draft
                </Button>
                <Button
                  size="sm"
                  onClick={() => void startPublish()}
                  disabled={saving}
                  title={page.status === "clean" && !dirty ? "No text changes; uploads any images Azure is missing" : "Publish to Azure DevOps"}
                >
                  <IconCloudUpload /> Publish
                </Button>
                {page.webUrl && (
                  <Button variant="ghost" size="icon-sm" title="Open in Azure DevOps" onClick={() => openExternal(page.webUrl!)}>
                    <IconExternalLink />
                  </Button>
                )}
              </div>
              {page.status === "conflict" && (
                <div className="flex items-center gap-2 border-b bg-destructive/5 px-3 py-1.5 text-xs">
                  <IconAlertTriangle className="size-3.5 text-destructive" />
                  Someone changed this page in Azure DevOps after your draft was started. Check <b>Changes</b> before publishing.
                </div>
              )}
              {staleByAssistant && (
                <div className="flex items-center gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs">
                  <IconAlertTriangle className="size-3.5 text-amber-500" />
                  The assistant changed this page&apos;s draft while you have unsaved edits.
                  <Button variant="outline" size="sm" className="h-6" onClick={() => void openPage(page.path, { force: true })}>
                    Load its version
                  </Button>
                  <Button variant="ghost" size="sm" className="h-6" onClick={() => setStaleByAssistant(false)}>
                    Keep mine
                  </Button>
                </div>
              )}
              {view === "changes" && page.published != null ? (
                <div className="min-h-0 flex-1 overflow-auto p-3">
                  <p className="mb-2 text-xs text-muted-foreground">Azure DevOps (left) → your saved draft (right). Unsaved edits are not included.</p>
                  <DiffView original={page.published} modified={page.content} path={page.file} maxHeight="none" />
                </div>
              ) : (
                <>
                  <WikiToolbar editor={editor} source={source != null} onToggleSource={toggleSource} />
                  <div className={cn("min-h-0 flex-1", source != null ? "flex" : "hidden")}>
                    {source != null && (
                      <div className="min-h-0 flex-1">
                        <CodeEditor value={source} language="markdown" onChange={(v) => setSource(v)} />
                      </div>
                    )}
                  </div>
                  <div className={cn("min-h-0 flex-1 overflow-y-auto", source != null && "hidden")}>
                    <WikiEditorContent editor={editor} className="mx-auto max-w-4xl px-8 py-6" />
                  </div>
                </>
              )}
              {issues.length > 0 && view === "edit" && (
                <details className="max-h-40 shrink-0 overflow-y-auto border-t px-3 py-2">
                  <summary className="cursor-pointer text-xs font-medium">
                    {issues.length} markdown issue{issues.length === 1 ? "" : "s"} for Azure DevOps
                  </summary>
                  <div className="mt-2">
                    <IssuesList issues={issues} onJump={() => source == null && toggleSource()} />
                  </div>
                </details>
              )}
            </>
          )}
        </ResizablePanel>
      </ResizablePanelGroup>

      <PageDialogView
        dialog={dialog}
        allPaths={allPaths}
        onClose={() => setDialog(null)}
        onDone={async (path) => {
          setDialog(null)
          await loadTree()
          await openPage(path, { force: true })
          router.replace("/azure-wiki")
        }}
      />
      <PublishDialog
        target={publish}
        onClose={() => setPublish(null)}
        onPublished={async () => {
          await loadTree()
          const cur = pageRef.current
          if (cur) await openPage(cur.path, { force: true })
        }}
      />
      <ExportDialog open={exportOpen} onClose={() => setExportOpen(false)} defaultFolder={tree ? `${tree.folder.replace(/[\\/]drafts[\\/][^\\/]+$/, "")}\\export` : ""} />
    </div>
  )
}

/** Text selected in the editor, for the assistant's context. */
function useEditorSelection(editor: ReturnType<typeof useWikiEditor>) {
  const [text, setText] = useState("")
  useEffect(() => {
    if (!editor) return
    let t: ReturnType<typeof setTimeout> | undefined
    const on = () => {
      clearTimeout(t)
      t = setTimeout(() => {
        const { from, to } = editor.state.selection
        setText(from === to ? "" : editor.state.doc.textBetween(from, to, "\n").slice(0, 4000))
      }, 300)
    }
    editor.on("selectionUpdate", on)
    return () => {
      clearTimeout(t)
      editor.off("selectionUpdate", on)
    }
  }, [editor])
  return text
}

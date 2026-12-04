"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import {
  IconApi,
  IconSchema,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconDotsVertical,
  IconDownload,
  IconFolder,
  IconFolderOpen,
  IconHistory,
  IconPencil,
  IconPlayerPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconUpload,
  IconArrowUp,
  IconArrowDown,
  IconClearAll,
  IconX,
} from "@tabler/icons-react"
import { Badge } from "@/components/ui/badge"
import type { Tab } from "./request-pane"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { askConfirm } from "@/lib/confirm"
import { errorMessage } from "@/lib/settings"
import { cn } from "@/lib/utils"
import {
  methodColor,
  wcCacheClear,
  wcCollectionDelete,
  wcCollectionExport,
  wcCollectionImport,
  wcCollectionSave,
  wcDomains,
  wcHistory,
  wcHistoryClear,
  wcRequestDelete,
  wcRequestSave,
  wcRequestsReorder,
  wcServices,
  type Domain,
  type DomainServices,
  type HistoryEntry,
  type ServiceSummary,
  type WcCollection,
  type WcEnvironment,
  type WcRequest,
} from "@/lib/windchill"
import { setDragPins } from "@/lib/assistant/drag"
import { usePrompt } from "./editors"
import { historyPin, requestPin, resultPin, servicePin } from "./pins"

export function MethodTag({ method, className }: { method: string; className?: string }) {
  const m = method.toUpperCase()
  return (
    <span className={cn("w-12 shrink-0 font-mono text-xs font-bold tracking-tight", methodColor(m), className)}>
      {m === "DELETE" ? "DEL" : m}
    </span>
  )
}

const row = "flex w-full min-w-0 items-center gap-2 rounded px-2 py-0 text-left text-xs hover:bg-muted"

// ---- APIs (catalog) -----------------------------------------------------------------

type DomainState = { version: string; loading: boolean; syncing?: boolean; data?: DomainServices; error?: string }

function pickVersion(env: WcEnvironment | undefined, d: Domain) {
  const want = Number((env?.apiVersion || "").replace(/^v/i, ""))
  return `v${want && want <= d.latestVersion ? want : d.latestVersion}`
}

function CatalogTree({
  env,
  ready,
  onOpenService,
  onOpenMetadata,
}: {
  env: WcEnvironment | undefined
  ready: boolean
  onOpenService: (domain: string, version: string, s: ServiceSummary) => void
  onOpenMetadata: (domain: string, version: string) => void
}) {
  const [domains, setDomains] = useState<Domain[] | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState<Record<string, DomainState>>({})
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState("")
  const [showNav, setShowNav] = useState(false)

  const envId = env?.id ?? ""

  const loadDomains = useCallback(async () => {
    if (!envId || !ready) return
    setLoading(true)
    setError("")
    try {
      setDomains(await wcDomains(envId))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setLoading(false)
    }
  }, [envId, ready])

  useEffect(() => {
    setDomains(null)
    setOpen({})
    setOpenGroups(new Set())
    void loadDomains()
  }, [loadDomains])

  const loadServices = useCallback(
    async (d: Domain, version: string, refresh = false) => {
      setOpen((o) => ({ ...o, [d.id]: { version, loading: true, data: refresh ? undefined : o[d.id]?.data } }))
      try {
        const data = await wcServices(envId, d.id, version, refresh)
        setOpen((o) => ({ ...o, [d.id]: { version, loading: false, data } }))
        // Served from cache: show it now, then read Windchill again so new or
        // changed services appear without pressing reload.
        if (data.cacheAgeSecs != null) {
          setOpen((o) => (o[d.id]?.version === version ? { ...o, [d.id]: { ...o[d.id], syncing: true } } : o))
          wcServices(envId, d.id, version, true)
            .then((live) => setOpen((o) => (o[d.id]?.version === version ? { ...o, [d.id]: { version, loading: false, data: live } } : o)))
            .catch(() => setOpen((o) => (o[d.id]?.version === version ? { ...o, [d.id]: { ...o[d.id], syncing: false } } : o)))
        }
      } catch (e) {
        setOpen((o) => ({ ...o, [d.id]: { version, loading: false, error: errorMessage(e) } }))
      }
    },
    [envId],
  )

  const toggleDomain = (d: Domain) => {
    if (open[d.id]) {
      setOpen((o) => {
        const n = { ...o }
        delete n[d.id]
        return n
      })
    } else {
      void loadServices(d, pickVersion(env, d))
    }
  }

  const toggleGroup = (key: string) =>
    setOpenGroups((s) => {
      const n = new Set(s)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })

  const q = filter.trim().toLowerCase()
  const matches = (s: ServiceSummary) =>
    (showNav || s.kind !== "navigation") && (!q || `${s.method} ${s.path} ${s.summary} ${s.group}`.toLowerCase().includes(q))

  if (!env) return <p className="p-4 text-xs text-muted-foreground">Add a Windchill environment to browse its REST services.</p>
  if (!ready)
    return <p className="p-4 text-xs text-muted-foreground">Log in to {env.name} (top bar) to list its REST services.</p>

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b p-2">
        <div className="relative">
          <IconSearch className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="h-8 pl-8 text-xs" placeholder="Filter services in open domains" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <div className="flex items-center justify-between">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={showNav} onCheckedChange={(on) => setShowNav(!!on)} />
            Navigation paths
          </label>
          <Button variant="ghost" size="icon-xs" title="Reload domains" onClick={() => void loadDomains()}>
            <IconRefresh />
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {loading && (
          <div className="flex items-center gap-2 p-2 text-xs text-muted-foreground">
            <Spinner className="size-4" /> Loading domains…
          </div>
        )}
        {error && <p className="p-2 text-xs text-destructive">{error}</p>}
        {domains?.map((d) => {
          const st = open[d.id]
          const domainHit = !q || d.name.toLowerCase().includes(q) || d.id.toLowerCase().includes(q)
          const services = st?.data?.services.filter(matches) ?? []
          if (q && !domainHit && !(st?.data && services.length)) return null
          const groups = new Map<string, ServiceSummary[]>()
          for (const s of services) groups.set(s.group, [...(groups.get(s.group) ?? []), s])
          return (
            <div key={d.id}>
              <div className="group flex items-center" title={st?.syncing ? "Checking Windchill for new services…" : undefined}>
                <button type="button" className={cn(row, "font-medium")} onClick={() => toggleDomain(d)} title={d.description}>
                  {st ? <IconChevronDown className="size-4 shrink-0" /> : <IconChevronRight className="size-4 shrink-0" />}
                  {st ? <IconFolderOpen className="size-4 shrink-0 text-amber-500" /> : <IconFolder className="size-4 shrink-0 text-amber-500" />}
                  <span className="truncate">{d.name.replace(/^PTC /, "").replace(/ Domain$/, "")}</span>
                  <span className="ml-auto text-xs font-normal text-muted-foreground">{d.id}</span>
                </button>
                {st && (
                  <select
                    className="ml-2 h-6 rounded border bg-transparent px-0 text-xs"
                    value={st.version}
                    onChange={(e) => void loadServices(d, e.target.value)}
                    title="API version"
                  >
                    {Array.from({ length: d.latestVersion }, (_, i) => `v${d.latestVersion - i}`).map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                )}
                {st?.syncing && <Spinner className="ml-2 size-4 text-muted-foreground" />}
                {st && !st.syncing && (
                  <Button variant="ghost" size="icon-xs" className="opacity-0 group-hover:opacity-100" title="Reload from Windchill" onClick={() => void loadServices(d, st.version, true)}>
                    <IconRefresh />
                  </Button>
                )}
              </div>
              {st && (
                <div className="ml-4 border-l pl-2">
                  {st.loading && (
                    <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
                      <Spinner className="size-4" /> Reading {d.id} {st.version} docs…
                    </div>
                  )}
                  <button
                    type="button"
                    className={row}
                    title={`Entity types, properties and navigations of ${d.id} ${st.version} ($metadata)`}
                    onClick={() => onOpenMetadata(d.id, st.version)}
                  >
                    <IconSchema className="size-4 shrink-0 text-sky-600 dark:text-sky-400" />
                    <span className="truncate font-mono text-xs">$metadata</span>
                  </button>
                  {st.error && <p className="px-2 py-2 text-xs text-destructive">{st.error}</p>}
                  {st.data && services.length === 0 && <p className="px-2 py-2 text-xs text-muted-foreground">No services match.</p>}
                  {[...groups.entries()].map(([g, list]) => {
                    const key = `${d.id}/${g}`
                    const gOpen = openGroups.has(key) || (!!q && list.length <= 40)
                    return (
                      <div key={g}>
                        <button type="button" className={row} onClick={() => toggleGroup(key)}>
                          {gOpen ? <IconChevronDown className="size-4 shrink-0" /> : <IconChevronRight className="size-4 shrink-0" />}
                          <IconFolder className="size-4 shrink-0 text-muted-foreground" />
                          <span className="truncate">{g}</span>
                          <span className="ml-auto text-xs text-muted-foreground">{list.length}</span>
                        </button>
                        {gOpen && (
                          <div className="ml-4 border-l pl-2">
                            {list.map((s) => (
                              <button
                                key={`${s.method} ${s.path}`}
                                type="button"
                                className={cn(row, s.deprecated && "opacity-60")}
                                title={`${s.summary}\n${s.method} ${s.path}`}
                                draggable
                                onDragStart={(e) => setDragPins(e, [servicePin(d.id, st.version, s, env?.name)])}
                                onClick={() => onOpenService(d.id, st.version, s)}
                              >
                                <MethodTag method={s.method} />
                                <span className="truncate font-mono text-xs">{s.path}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
        {domains && (
          <div className="px-2 pt-2 pb-2">
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={async () => {
                await wcCacheClear(envId)
                setOpen({})
                toast.success("Catalog cache cleared")
              }}
            >
              Clear cached docs
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

// ---- collections ----------------------------------------------------------------------

function Collections({
  collections,
  activeRequestId,
  onChanged,
  onOpenRequest,
  onRun,
}: {
  collections: WcCollection[]
  activeRequestId: string
  onChanged: () => Promise<void>
  onOpenRequest: (r: WcRequest) => void
  onRun: (c: WcCollection) => void
}) {
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [promptNode, ask] = usePrompt()
  const act = (fn: () => Promise<unknown>) => () => {
    fn()
      .then(() => onChanged())
      .catch((e) => toast.error(errorMessage(e)))
  }

  const create = act(async () => {
    const name = await ask("New collection", "Name")
    if (name) await wcCollectionSave({ name })
  })

  const importFile = () => {
    const input = document.createElement("input")
    input.type = "file"
    input.accept = ".json,application/json"
    input.onchange = () => {
      const f = input.files?.[0]
      if (!f) return
      f.text()
        .then((t) => wcCollectionImport(t))
        .then(() => onChanged())
        .then(() => toast.success("Collection imported"))
        .catch((e) => toast.error(errorMessage(e)))
    }
    input.click()
  }

  const exportCol = (c: WcCollection) =>
    wcCollectionExport(c.id)
      .then((json) => {
        const a = document.createElement("a")
        a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }))
        a.download = `${c.name.replace(/[^\w.-]+/g, "_")}.wc-collection.json`
        a.click()
        URL.revokeObjectURL(a.href)
      })
      .catch((e) => toast.error(errorMessage(e)))

  const move = (c: WcCollection, i: number, delta: number) =>
    act(async () => {
      const ids = c.requests.map((r) => r.id)
      const j = i + delta
      if (j < 0 || j >= ids.length) return
      ;[ids[i], ids[j]] = [ids[j], ids[i]]
      await wcRequestsReorder(c.id, ids)
    })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {promptNode}
      <div className="flex gap-2 border-b p-2">
        <Button variant="outline" size="xs" onClick={create}>
          <IconPlus /> New collection
        </Button>
        <Button variant="ghost" size="xs" onClick={importFile}>
          <IconUpload /> Import
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {collections.length === 0 && (
          <p className="p-2 text-xs text-muted-foreground">No collections. Open a service from APIs, then Save it into a new collection.</p>
        )}
        {collections.map((c) => {
          const isOpen = !closed.has(c.id)
          return (
            <div key={c.id}>
              <div className="group flex items-center">
                <button
                  type="button"
                  className={cn(row, "font-medium")}
                  onClick={() =>
                    setClosed((s) => {
                      const n = new Set(s)
                      if (n.has(c.id)) n.delete(c.id)
                      else n.add(c.id)
                      return n
                    })
                  }
                  title={c.description}
                >
                  {isOpen ? <IconChevronDown className="size-4 shrink-0" /> : <IconChevronRight className="size-4 shrink-0" />}
                  {isOpen ? <IconFolderOpen className="size-4 shrink-0 text-sky-500" /> : <IconFolder className="size-4 shrink-0 text-sky-500" />}
                  <span className="truncate">{c.name}</span>
                  <span className="ml-auto text-xs font-normal text-muted-foreground">{c.requests.length}</span>
                </button>
                <Button variant="ghost" size="icon-xs" className="opacity-0 group-hover:opacity-100" title="Run collection" onClick={() => onRun(c)}>
                  <IconPlayerPlay />
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    className="flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-accent aria-expanded:opacity-100"
                    render={<button type="button" aria-label={`Actions for ${c.name}`} />}
                  >
                    <IconDotsVertical className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-48 text-xs">
                    <DropdownMenuItem onClick={() => onRun(c)}>
                      <IconPlayerPlay className="size-4" /> Run collection
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={act(async () => {
                        const name = await ask("Rename collection", "Name", c.name)
                        if (name) await wcCollectionSave({ ...c, name })
                      })}
                    >
                      <IconPencil className="size-4" /> Rename
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void exportCol(c)}>
                      <IconDownload className="size-4" /> Export JSON
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="text-destructive"
                      onClick={act(async () => {
                        if (await askConfirm(`Delete collection "${c.name}" and its ${c.requests.length} requests?`, "Delete collection"))
                          await wcCollectionDelete(c.id)
                      })}
                    >
                      <IconTrash className="size-4" /> Delete
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {isOpen && (
                <div className="ml-4 border-l pl-2">
                  {c.requests.length === 0 && <p className="px-2 py-0 text-xs text-muted-foreground">Empty</p>}
                  {c.requests.map((r, i) => (
                    <div key={r.id} className="group flex items-center">
                      <button type="button" className={cn(row, activeRequestId === r.id && "bg-muted")} onClick={() => onOpenRequest(r)} title={r.url} draggable onDragStart={(e) => setDragPins(e, [requestPin(r.name, r)])}>
                        <MethodTag method={r.method} />
                        <span className="truncate">{r.name}</span>
                        {r.extracts.some((x) => x.enabled) && <span className="ml-auto text-xs text-muted-foreground" title="Sets variables">→</span>}
                      </button>
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          className="flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-accent aria-expanded:opacity-100"
                          render={<button type="button" aria-label={`Actions for ${r.name}`} />}
                        >
                          <IconDotsVertical className="size-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-44 text-xs">
                          <DropdownMenuItem onClick={move(c, i, -1)} disabled={i === 0}>
                            <IconArrowUp className="size-4" /> Move up
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={move(c, i, 1)} disabled={i === c.requests.length - 1}>
                            <IconArrowDown className="size-4" /> Move down
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={act(() => wcRequestSave({ ...r, id: "", name: `${r.name} copy`, position: 0 }))}>
                            <IconCopy className="size-4" /> Duplicate
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            className="text-destructive"
                            onClick={act(async () => {
                              if (await askConfirm(`Delete request "${r.name}"?`, "Delete request")) await wcRequestDelete(r.id)
                            })}
                          >
                            <IconTrash className="size-4" /> Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ---- history ---------------------------------------------------------------------------

function statusClass(h: { status: number; error: string }) {
  if (h.error || h.status === 0) return "text-destructive"
  if (h.status >= 400) return "text-amber-600 dark:text-amber-400"
  return "text-emerald-600 dark:text-emerald-400"
}

function History({ env, version, onOpen }: { env: WcEnvironment | undefined; version: number; onOpen: (h: HistoryEntry) => void }) {
  const [items, setItems] = useState<HistoryEntry[] | null>(null)
  const [search, setSearch] = useState("")
  const [thisEnv, setThisEnv] = useState(true)

  const load = useCallback(() => {
    wcHistory({ limit: 300, env: thisEnv ? env?.id : undefined, search: search || undefined })
      .then(setItems)
      .catch((e) => toast.error(errorMessage(e)))
  }, [env?.id, search, thisEnv])

  useEffect(() => {
    const t = setTimeout(load, 150)
    return () => clearTimeout(t)
  }, [load, version])

  const byDay = useMemo(() => {
    const m = new Map<string, HistoryEntry[]>()
    for (const h of items ?? []) {
      const day = new Date(h.createdAt * 1000).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
      m.set(day, [...(m.get(day) ?? []), h])
    }
    return [...m.entries()]
  }, [items])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b p-2">
        <div className="relative">
          <IconSearch className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input className="h-8 pl-8 text-xs" placeholder="Search URL or name" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <div className="flex items-center justify-between">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={thisEnv} onCheckedChange={(on) => setThisEnv(!!on)} />
            Only {env?.name ?? "this environment"}
          </label>
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            onClick={async () => {
              if (!(await askConfirm("Clear all Windchill call history?", "Clear history"))) return
              await wcHistoryClear()
              load()
            }}
          >
            Clear
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {items?.length === 0 && <p className="p-2 text-xs text-muted-foreground">No calls yet.</p>}
        {byDay.map(([day, list]) => (
          <div key={day}>
            <div className="px-2 pt-2 pb-0 text-xs font-medium tracking-wide text-muted-foreground uppercase">{day}</div>
            {list.map((h) => {
              let path = h.url
              try {
                const u = new URL(h.url)
                path = decodeURIComponent(u.pathname.replace(/^.*\/servlet\/odata/, "") + u.search)
              } catch {}
              return (
                <button key={h.id} type="button" className={cn(row, "items-start")} onClick={() => onOpen(h)} title={`${h.url}\n${h.error}`} draggable onDragStart={(e) => setDragPins(e, [historyPin(h)])}>
                  <MethodTag method={h.method} className="pt-px" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-mono text-xs">{h.requestName || path}</span>
                    <span className="flex gap-2 text-xs text-muted-foreground">
                      <span className={statusClass(h)}>{h.error ? "error" : h.status}</span>
                      <span>{h.durationMs} ms</span>
                      {!thisEnv && <span>{h.envName}</span>}
                      {h.source !== "ui" && <span>{h.source}</span>}
                      <span className="ml-auto">{new Date(h.createdAt * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</span>
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

// ---- open requests (always on top of the sidebar) ------------------------------------------

const OPEN_PANEL_KEY = "wc-api.open-panel"

function readCollapsed() {
  try {
    return localStorage.getItem(OPEN_PANEL_KEY) === "collapsed"
  } catch {
    return false
  }
}

/** Open request tabs: pick one, select some, close one, the selected, or all. */
function OpenRequests({
  tabs,
  active,
  onSelect,
  onClose,
}: {
  tabs: Tab[]
  active: string
  onSelect: (key: string) => void
  onClose: (keys: string[]) => void
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState("")
  // selection only counts tabs that are still open
  const chosen = tabs.filter((t) => picked.has(t.key)).map((t) => t.key)
  const q = filter.trim().toLowerCase()
  const shown = q ? tabs.filter((t) => `${t.spec.method} ${t.title} ${t.spec.url}`.toLowerCase().includes(q)) : tabs
  const allShown = shown.length > 0 && shown.every((t) => picked.has(t.key))
  const someShown = shown.some((t) => picked.has(t.key))
  const setMany = (keys: string[], on: boolean) =>
    setPicked((s) => {
      const n = new Set(s)
      for (const k of keys) {
        if (on) n.add(k)
        else n.delete(k)
      }
      return n
    })
  const close = (keys: string[]) => {
    onClose(keys)
    setMany(keys, false)
  }
  const toggleCollapsed = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem(OPEN_PANEL_KEY, c ? "open" : "collapsed")
      } catch {
        // per-viewer convenience only
      }
      return !c
    })
  }

  return (
    <div className="flex max-h-[40%] min-h-0 shrink-0 flex-col border-b">
      <div className="flex h-8 shrink-0 items-center gap-2 px-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
        >
          {collapsed ? <IconChevronRight className="size-4 shrink-0" /> : <IconChevronDown className="size-4 shrink-0" />}
          Open requests
          {tabs.length > 0 && <Badge variant="secondary">{tabs.length}</Badge>}
        </button>
        {!collapsed && tabs.length > 0 && (
          <>
            <Checkbox
              checked={allShown}
              indeterminate={!allShown && someShown}
              onCheckedChange={(on) => setMany(shown.map((t) => t.key), !!on)}
              aria-label="Select all open requests"
              title="Select all"
            />
            {chosen.length > 0 && (
              <Button variant="ghost" size="xs" onClick={() => close(chosen)} title="Close the selected requests">
                <IconX /> Close {chosen.length}
              </Button>
            )}
            <Button variant="ghost" size="icon-xs" onClick={() => close(tabs.map((t) => t.key))} title="Close all open requests">
              <IconClearAll />
            </Button>
          </>
        )}
      </div>
      {!collapsed && (
        <>
          {tabs.length > 8 && (
            <div className="relative shrink-0 px-2 pb-2">
              <IconSearch className="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-[60%] text-muted-foreground" />
              <Input className="h-6 pl-8 text-xs" placeholder="Filter open requests" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </div>
          )}
          <div className="min-h-0 overflow-y-auto px-2 pb-2">
            {!tabs.length && <p className="px-2 pb-2 text-xs text-muted-foreground">None. Open one from APIs, Collections or History.</p>}
            {shown.map((t) => (
              <div
                key={t.key}
                className={cn("group flex items-center gap-2 rounded pr-0 hover:bg-muted", t.key === active && "bg-muted")}
                title={t.spec.url}
              >
                <Checkbox
                  className={cn("ml-2 shrink-0", !picked.has(t.key) && !someShown && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")}
                  checked={picked.has(t.key)}
                  onCheckedChange={(on) => setMany([t.key], !!on)}
                  aria-label={`Select ${t.title}`}
                />
                <button
                  type="button"
                  className={cn(row, "hover:bg-transparent")}
                  onClick={() => onSelect(t.key)}
                  draggable
                  onDragStart={(e) => {
                    // the checked tabs when this one is among them, else just this one; responses ride along
                    const list = picked.has(t.key) ? tabs.filter((x) => picked.has(x.key)) : [t]
                    setDragPins(e, list.flatMap((x) => [requestPin(x.title, x.spec), ...(x.result ? [resultPin(x.title, x.result)] : [])]))
                  }}
                >
                  <MethodTag method={t.spec.method} />
                  <span className={cn("truncate", !t.savedId && "italic", t.key === active && "font-medium")}>{t.title}</span>
                  {t.running && <Spinner className="size-4 shrink-0" />}
                  {t.dirty && <span className="size-2 shrink-0 rounded-full bg-amber-500" title="Unsaved changes" />}
                  {t.result && !t.running && (
                    <span
                      className={cn(
                        "ml-auto shrink-0 text-xs",
                        t.result.status >= 400 || t.result.error ? "text-destructive" : "text-muted-foreground",
                      )}
                    >
                      {t.result.status || "err"}
                    </span>
                  )}
                </button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  onClick={() => close([t.key])}
                  aria-label={`Close ${t.title}`}
                  title="Close"
                >
                  <IconX />
                </Button>
              </div>
            ))}
            {tabs.length > 0 && !shown.length && <p className="px-2 text-xs text-muted-foreground">No open request matches.</p>}
          </div>
        </>
      )}
    </div>
  )
}

// ---- shell -------------------------------------------------------------------------------

export function Sidebar(props: {
  openTabs: Tab[]
  activeTab: string
  onSelectTab: (key: string) => void
  onCloseTabs: (keys: string[]) => void
  env: WcEnvironment | undefined
  sessionOk: boolean
  collections: WcCollection[]
  activeRequestId: string
  historyVersion: number
  onCollectionsChanged: () => Promise<void>
  onOpenService: (domain: string, version: string, s: ServiceSummary) => void
  onOpenMetadata: (domain: string, version: string) => void
  onOpenRequest: (r: WcRequest) => void
  onRunCollection: (c: WcCollection) => void
  onOpenHistory: (h: HistoryEntry) => void
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <OpenRequests tabs={props.openTabs} active={props.activeTab} onSelect={props.onSelectTab} onClose={props.onCloseTabs} />
      <Tabs defaultValue="apis" className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList className="m-2 mb-0 grid w-auto grid-cols-3">
          <TabsTrigger value="apis" className="text-xs">
            <IconApi className="size-4" /> APIs
          </TabsTrigger>
          <TabsTrigger value="collections" className="text-xs">
            <IconFolder className="size-4" /> Collections
          </TabsTrigger>
          <TabsTrigger value="history" className="text-xs">
            <IconHistory className="size-4" /> History
          </TabsTrigger>
        </TabsList>
        <TabsContent value="apis" className="flex min-h-0 flex-1 flex-col">
          <CatalogTree env={props.env} ready={props.sessionOk} onOpenService={props.onOpenService} onOpenMetadata={props.onOpenMetadata} />
        </TabsContent>
        <TabsContent value="collections" className="flex min-h-0 flex-1 flex-col">
          <Collections
            collections={props.collections}
            activeRequestId={props.activeRequestId}
            onChanged={props.onCollectionsChanged}
            onOpenRequest={props.onOpenRequest}
            onRun={props.onRunCollection}
          />
        </TabsContent>
        <TabsContent value="history" className="flex min-h-0 flex-1 flex-col">
          <History env={props.env} version={props.historyVersion} onOpen={props.onOpenHistory} />
        </TabsContent>
      </Tabs>
    </div>
  )
}

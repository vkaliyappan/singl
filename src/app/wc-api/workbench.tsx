"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import {
  IconCircleCheckFilled,
  IconCircleXFilled,
  IconLock,
  IconLogin,
  IconLogout,
  IconPlayerPlay,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconX,
} from "@tabler/icons-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Spinner } from "@/components/ui/spinner"
import { askConfirm } from "@/lib/confirm"
import { errorMessage } from "@/lib/settings"
import { cn } from "@/lib/utils"
import {
  METHODS,
  emptySpec,
  isWrite,
  onRunStep,
  runOk,
  specFromService,
  wcCancel,
  wcCollectionRun,
  wcCollections,
  wcCollectionSave,
  wcEnvsList,
  wcHistoryGet,
  wcLoginCancel,
  wcLoginPoll,
  wcLoginRestart,
  wcLoginStart,
  wcRequestSave,
  wcSend,
  wcServiceDetail,
  wcSessionCheck,
  wcSessionClear,
  wcSessionStatus,
  type HistoryEntry,
  type KeyValue,
  type RequestSpec,
  type RunResult,
  type ServiceSummary,
  type WcCollection,
  type WcEnvironment,
  type WcRequest,
  type WcSessionStatus,
} from "@/lib/windchill"
import { metadataUrl } from "@/lib/wc-metadata"
import { useAssistantAction, useAssistantContext } from "@/lib/assistant/context"
import { WcEnvironmentsDialog } from "./env-manager"
import { RequestPane, type Tab } from "./request-pane"
import { forgetTabScroll } from "./view-state"
import { MethodTag, Sidebar } from "./sidebar"

const ENV_KEY = "wc-api.env"
const TABS_KEY = "wc-api.tabs"

const newKey = () => Math.random().toString(36).slice(2, 10)

function store<T>(key: string, value: T) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {}
}

function restore<T>(key: string): T | null {
  try {
    const v = localStorage.getItem(key)
    return v ? (JSON.parse(v) as T) : null
  } catch {
    return null
  }
}

function titleFor(spec: RequestSpec) {
  const path = spec.url.replace(/^\{\{odata\}\}\/v\d+\//, "").replace(/^https?:\/\/[^/]+/, "")
  return path.length > 40 ? `…${path.slice(-40)}` : path || "New request"
}

/** A request as the assistant sees it. */
const specView = (s: RequestSpec) => ({
  method: s.method,
  url: s.url,
  params: s.query.filter((q) => q.enabled && q.key).map((q) => ({ key: q.key, value: q.value, in: q.in ?? "query" })),
  headers: s.headers.filter((h) => h.enabled && h.key).map((h) => ({ key: h.key, value: h.value })),
  body: s.body || undefined,
})

/** A response as the assistant sees it, body cut at `max` characters. */
const resultView = (r: RunResult, max: number) => ({
  environment: r.envName,
  url: r.finalUrl || r.url,
  status: r.status,
  statusText: r.statusText,
  durationMs: r.durationMs,
  error: r.error || undefined,
  sessionExpired: r.sessionExpired || undefined,
  extracted: r.extracted.length ? r.extracted : undefined,
  body: r.body.length > max ? `${r.body.slice(0, max)}\n… (${r.body.length - max} more characters; pass a larger maxChars)` : r.body,
})

const parseKv = (json: string): KeyValue[] => {
  try {
    return (JSON.parse(json) as KeyValue[]).filter((h) => h.value !== "••••••" && h.value !== "(added automatically)")
  } catch {
    return []
  }
}

export function Workbench() {
  const [envs, setEnvs] = useState<WcEnvironment[]>([])
  const [envId, setEnvId] = useState("")
  const [session, setSession] = useState<WcSessionStatus | null>(null)
  const [checking, setChecking] = useState(false)
  const [envDialog, setEnvDialog] = useState(false)
  const [collections, setCollections] = useState<WcCollection[]>([])
  // The page renders only after mount, so the saved tabs can be read up front.
  const [tabs, setTabs] = useState<Tab[]>(() => restore<{ tabs: Tab[] }>(TABS_KEY)?.tabs ?? [])
  const [active, setActive] = useState(() => restore<{ active: string }>(TABS_KEY)?.active ?? "")
  const [historyVersion, setHistoryVersion] = useState(0)
  const [saveFor, setSaveFor] = useState<{ tab: Tab; asNew: boolean } | null>(null)
  const [runFor, setRunFor] = useState<WcCollection | null>(null)

  const env = envs.find((e) => e.id === envId)
  const sessionOk = !!session?.exists && session.valid !== false
  const tab = tabs.find((t) => t.key === active)

  // ---- load ---------------------------------------------------------------------
  const loadEnvs = useCallback(async () => {
    const list = await wcEnvsList()
    setEnvs(list)
    setEnvId((cur) => {
      const enabled = list.filter((e) => e.enabled)
      if (cur && enabled.some((e) => e.id === cur)) return cur
      const saved = restore<string>(ENV_KEY)
      return enabled.find((e) => e.id === saved)?.id ?? enabled[0]?.id ?? ""
    })
    return list
  }, [])

  const loadCollections = useCallback(async () => setCollections(await wcCollections()), [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the backend
    Promise.all([loadEnvs(), loadCollections()])
      .then(([list]) => {
        if (list.length === 0) setEnvDialog(true)
      })
      .catch((e) => toast.error(errorMessage(e)))
  }, [loadEnvs, loadCollections])

  useEffect(() => {
    // Responses and schemas can be megabytes; only the requests are kept.
    const slim = tabs.map((t) => ({
      ...t,
      result: undefined,
      compare: undefined,
      running: undefined,
      doc: t.doc && { ...t.doc, bodySchema: null, responseSchema: null },
      // the response is not kept, so its next one should scroll to the focus again
      view: t.view && { ...t.view, xmlFocusDone: undefined },
    }))
    store(TABS_KEY, { tabs: slim, active })
  }, [tabs, active])

  // ---- session ------------------------------------------------------------------
  const refreshSession = useCallback(
    async (live: boolean) => {
      if (!envId) return setSession(null)
      const st = await wcSessionStatus(envId)
      setSession(st)
      if (live && st.exists) {
        setChecking(true)
        try {
          setSession(await wcSessionCheck(envId))
        } catch (e) {
          toast.error(errorMessage(e))
        } finally {
          setChecking(false)
        }
      }
    },
    [envId],
  )

  useEffect(() => {
    if (envId) store(ENV_KEY, envId)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reads the saved login from the backend
    refreshSession(true).catch((e) => toast.error(errorMessage(e)))
  }, [envId, refreshSession])

  // While the login window is open, poll until the login is saved. One poll at
  // a time: the next starts only after the previous answered.
  useEffect(() => {
    if (!session?.loginOpen || !envId) return
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      try {
        const st = await wcLoginPoll(envId)
        if (stop) return
        setSession(st)
        if (!st.loginOpen) {
          if (st.valid) toast.success(`Logged in to ${env?.name}`)
          return
        }
      } catch {}
      if (!stop) timer = setTimeout(tick, 2500)
    }
    timer = setTimeout(tick, 2500)
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [session?.loginOpen, envId, env?.name])

  const login = async () => {
    try {
      setSession(await wcLoginStart(envId))
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  // ---- tabs ----------------------------------------------------------------------
  const updateTab = (key: string, patch: Partial<Tab> | ((t: Tab) => Partial<Tab>)) =>
    setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, ...(typeof patch === "function" ? patch(t) : patch) } : t)))

  const openTab = (t: Omit<Tab, "key">, reuseSavedId?: string) => {
    const existing = reuseSavedId ? tabs.find((x) => x.savedId === reuseSavedId) : undefined
    if (existing) return setActive(existing.key)
    const key = newKey()
    setTabs((ts) => [...ts, { ...t, key }])
    setActive(key)
    return key
  }

  /** Closes tabs (one confirmation for any unsaved saved requests among them). */
  const closeTabs = async (keys: string[]) => {
    const closing = tabs.filter((x) => keys.includes(x.key))
    if (!closing.length) return
    const unsaved = closing.filter((t) => t.dirty && t.savedId)
    if (unsaved.length) {
      const msg =
        unsaved.length === 1
          ? `Close "${unsaved[0].title}" without saving?`
          : `${unsaved.length} requests have unsaved changes (${unsaved.map((t) => t.title).join(", ")}). Close them without saving?`
      if (!(await askConfirm(msg, "Unsaved changes"))) return
    }
    for (const t of closing) {
      if (t.running) void wcCancel(t.running)
      forgetTabScroll(t.key)
    }
    const gone = new Set(closing.map((t) => t.key))
    setTabs((ts) => {
      const next = ts.filter((x) => !gone.has(x.key))
      if (gone.has(active)) {
        // the nearest open tab to the left of the active one, else the first left
        const at = ts.findIndex((x) => x.key === active)
        const left = ts.slice(0, at).reverse().find((x) => !gone.has(x.key))
        setActive((left ?? next[0])?.key ?? "")
      }
      return next
    })
  }
  const closeTab = (key: string) => closeTabs([key])

  const openService = async (domain: string, version: string, s: ServiceSummary) => {
    try {
      const doc = await wcServiceDetail(envId, domain, version, s.method, s.path)
      const spec = specFromService(doc)
      openTab({ title: `${s.path}`, spec, dirty: false, doc })
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  /**
   * A domain's `$metadata` in its own tab (an open one is reused), sent so the
   * XML shows, and pointed at `fq` in both the Metadata view and the XML.
   */
  const openMetadata = async (domain: string, version: string, fq?: string) => {
    const url = metadataUrl(domain, version)
    // `#n` makes a repeat click on the same type scroll to it again
    const focus = { metaFocus: fq, xmlFocus: fq ? `${fq}#${newKey()}` : undefined }
    let t = tabs.find((x) => !x.savedId && x.spec.url.toLowerCase() === url.toLowerCase())
    if (t) {
      // show the type in the Metadata view too, from a fresh trail
      updateTab(t.key, (x) => ({ ...focus, view: { ...x.view, reqTab: "metadata", metaTrail: undefined, metaSearch: "" } }))
      setActive(t.key)
      if (t.result || t.running) return
      t = { ...t, ...focus }
    } else {
      t = {
        key: newKey(),
        title: `${domain} ${version} $metadata`,
        spec: { ...emptySpec(), url, headers: [{ key: "Accept", value: "application/xml", enabled: true }] },
        dirty: false,
        ...focus,
      }
      const fresh = t
      setTabs((ts) => [...ts, fresh])
      setActive(fresh.key)
    }
    const r = await send(t)
    if (r) updateTab(t.key, { result: r, compare: undefined })
  }

  const openRequest = (r: WcRequest) =>
    openTab(
      {
        title: r.name,
        spec: { method: r.method, url: r.url, query: r.query, headers: r.headers, body: r.body, extracts: r.extracts },
        savedId: r.id,
        collectionId: r.collectionId,
        dirty: false,
      },
      r.id,
    )

  const openHistory = async (h: HistoryEntry) => {
    try {
      const full = await wcHistoryGet(h.id)
      const result: RunResult = {
        historyId: full.id,
        envId: full.envId,
        envName: full.envName,
        requestName: full.requestName,
        method: full.method,
        url: full.url,
        requestHeaders: parseKv(full.requestHeaders),
        requestBody: full.requestBody,
        status: full.status,
        statusText: "",
        headers: parseKv(full.responseHeaders),
        body: full.responseBody,
        durationMs: full.durationMs,
        finalUrl: full.url,
        sessionExpired: false,
        csrfAdded: false,
        extracted: [],
        extractErrors: [],
        error: full.error,
      }
      openTab({
        title: full.requestName || titleFor({ ...emptySpec(), url: full.url }),
        spec: { method: full.method, url: full.url, query: [], headers: parseKv(full.requestHeaders), body: full.requestBody, extracts: [] },
        dirty: false,
        result,
      })
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  // ---- send ------------------------------------------------------------------------
  const send = async (t: Tab, onEnv = envId): Promise<RunResult | null> => {
    const target = envs.find((e) => e.id === onEnv)
    if (!target) {
      toast.error("Pick a Windchill environment first.")
      return null
    }
    if (isWrite(t.spec.method) && target.protected) {
      const ok = await askConfirm(`${t.spec.method} changes data on the PROTECTED environment "${target.name}". Send it?`, "Protected environment")
      if (!ok) return null
    }
    const jobId = newKey()
    updateTab(t.key, { running: jobId, ...(onEnv === envId ? { result: undefined, compare: undefined } : {}) })
    try {
      const r = await wcSend(onEnv, {
        ...t.spec,
        requestId: t.savedId ?? "",
        requestName: t.savedId ? t.title : "",
        collectionId: t.collectionId ?? "",
      }, jobId)
      if (r.sessionExpired && onEnv === envId) void refreshSession(false)
      if (r.extracted.length) void loadEnvs()
      return r
    } catch (e) {
      const msg = errorMessage(e)
      if (msg !== "cancelled") toast.error(msg)
      return null
    } finally {
      updateTab(t.key, { running: undefined })
      setHistoryVersion((v) => v + 1)
    }
  }

  const sendActive = async () => {
    if (!tab || tab.running) return
    const r = await send(tab)
    if (r) updateTab(tab.key, { result: r, compare: undefined })
  }

  const compare = async (otherEnvId: string) => {
    if (!tab) return
    const t = tab
    const a = await send(t)
    if (!a) return
    updateTab(t.key, { result: a })
    const b = await send(t, otherEnvId)
    if (b) updateTab(t.key, { result: a, compare: b })
  }

  // ---- save ---------------------------------------------------------------------------
  const saveTab = async (t: Tab, asNew: boolean) => {
    if (t.savedId && !asNew) {
      try {
        const saved = await wcRequestSave({
          id: t.savedId,
          collectionId: t.collectionId ?? "",
          name: t.title,
          ...t.spec,
          notes: "",
          position: 0,
        })
        updateTab(t.key, { dirty: false, title: saved.name })
        await loadCollections()
        toast.success(`Saved ${saved.name}`)
      } catch (e) {
        toast.error(errorMessage(e))
      }
    } else {
      setSaveFor({ tab: t, asNew })
    }
  }

  // Keyboard: Ctrl+Enter send, Ctrl+S save.
  const keys = useRef({ sendActive, saveTab, tab })
  useEffect(() => {
    keys.current = { sendActive, saveTab, tab }
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      if (e.key === "Enter") {
        e.preventDefault()
        void keys.current.sendActive()
      } else if (e.key.toLowerCase() === "s" && keys.current.tab) {
        e.preventDefault()
        void keys.current.saveTab(keys.current.tab, false)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  // ---- assistant: the page's state and actions, so a chat can drive it live ----------
  const tabsRef = useRef(tabs)
  useEffect(() => {
    tabsRef.current = tabs
  })
  useAssistantContext({
    screen: "wc-api",
    title: "Windchill REST API workbench",
    summary: tab
      ? `${env?.name ?? "No environment"} · ${tab.spec.method} ${tab.spec.url}${tab.result ? ` → ${tab.result.status || "error"}` : ""}`
      : `${env?.name ?? "No environment"} · no request open`,
    data: {
      environment: env ? { id: env.id, name: env.name, protected: env.protected, loggedIn: sessionOk } : null,
      environments: envs.filter((e) => e.enabled).map((e) => ({ id: e.id, name: e.name, protected: e.protected })),
      activeTab: tab ? { key: tab.key, title: tab.title, ...specView(tab.spec), result: tab.result ? resultView(tab.result, 2000) : null } : null,
      tabs: tabs.map((t) => ({ key: t.key, title: t.title, method: t.spec.method, url: t.spec.url, status: t.result?.status })),
      howTo:
        "Drive this page with run_ui_action: wc_fill_request fills the visible request (URL, method, params, headers, body), " +
        "wc_send_request sends it (GET/HEAD) and returns the response, wc_send_write_request sends POST/PATCH/PUT/DELETE. " +
        "URLs start with {{odata}}/<version>/<Domain>/..., e.g. {{odata}}/v7/ProdMgmt/Parts.",
    },
  })

  /** The tab an action targets: `key`, else the active one. */
  const targetTab = (key?: string) => {
    const list = tabsRef.current
    const t = key ? list.find((x) => x.key === key) : list.find((x) => x.key === keys.current.tab?.key) ?? list.find((x) => x.key === active)
    if (!t) throw new Error(key ? `No open tab "${key}".` : "No request is open. Call wc_fill_request with newTab: true first.")
    return t
  }

  const runFromAssistant = async (args: unknown, writes: boolean) => {
    const a = (args ?? {}) as { tab?: string; maxChars?: number }
    const t = targetTab(a.tab)
    if (isWrite(t.spec.method) !== writes)
      throw new Error(writes ? `${t.spec.method} does not change data: use wc_send_request.` : `${t.spec.method} changes data: use wc_send_write_request.`)
    if (t.running) throw new Error("That request is already running.")
    setActive(t.key)
    const r = await send(t)
    if (!r) throw new Error("The request was not sent (cancelled, declined, or failed; see the app's message).")
    updateTab(t.key, { result: r, compare: undefined })
    return resultView(r, Math.min(Math.max(Number(a.maxChars) || 20_000, 500), 200_000))
  }

  useAssistantAction(
    "wc_fill_request",
    {
      description:
        "Fill the visible Windchill REST request on screen (the user watches it change). Fields left out stay as they are. " +
        "params replace the query parameter rows unless mergeParams is true; path rows ({name} in the URL) use in: \"path\". " +
        "newTab: true opens a fresh tab instead of changing the active one.",
      inputSchema: {
        type: "object",
        properties: {
          newTab: { type: "boolean" },
          tab: { type: "string", description: "Key of an open tab (default: the active one)" },
          title: { type: "string" },
          method: { type: "string", enum: [...METHODS] },
          url: { type: "string", description: "e.g. {{odata}}/v7/ProdMgmt/Parts" },
          params: {
            type: "array",
            items: {
              type: "object",
              properties: { key: { type: "string" }, value: { type: "string" }, in: { type: "string", enum: ["query", "path"] } },
              required: ["key", "value"],
            },
          },
          mergeParams: { type: "boolean" },
          headers: {
            type: "array",
            items: { type: "object", properties: { key: { type: "string" }, value: { type: "string" } }, required: ["key", "value"] },
          },
          body: { type: "string", description: "Request body (JSON text)" },
        },
      },
    },
    (args) => {
      const a = (args ?? {}) as {
        newTab?: boolean
        tab?: string
        title?: string
        method?: string
        url?: string
        params?: { key: string; value: string; in?: string }[]
        mergeParams?: boolean
        headers?: { key: string; value: string }[]
        body?: string
      }
      const fresh = a.newTab || (!a.tab && !tabsRef.current.some((x) => x.key === active))
      const base: Tab = fresh ? { key: newKey(), title: "New request", spec: emptySpec(), dirty: false } : targetTab(a.tab)
      const spec: RequestSpec = { ...base.spec }
      if (a.method) spec.method = a.method.toUpperCase()
      if (a.url != null) spec.url = a.url
      if (a.params) {
        const rows: KeyValue[] = a.params.filter((p) => p?.key).map((p) => ({ key: p.key, value: String(p.value ?? ""), enabled: true, in: p.in === "path" ? "path" : "query" }))
        if (a.mergeParams) {
          const merged = spec.query.slice()
          for (const r of rows) {
            const i = merged.findIndex((q) => q.key === r.key && (q.in ?? "query") === r.in)
            if (i >= 0) merged[i] = r
            else merged.push(r)
          }
          spec.query = merged
        } else spec.query = rows
      }
      if (a.headers) spec.headers = a.headers.filter((h) => h?.key).map((h) => ({ key: h.key, value: String(h.value ?? ""), enabled: true }))
      if (a.body != null) spec.body = a.body
      const title = a.title || (fresh || !base.savedId ? titleFor(spec) : base.title)
      const next: Tab = { ...base, spec, title, dirty: !!base.savedId, view: { ...base.view, reqTab: a.body != null && !a.params ? "body" : "params" } }
      tabsRef.current = fresh ? [...tabsRef.current, next] : tabsRef.current.map((x) => (x.key === next.key ? next : x))
      setTabs((ts) => (fresh ? [...ts, next] : ts.map((x) => (x.key === next.key ? { ...x, ...next } : x))))
      setActive(next.key)
      return { tab: next.key, title, ...specView(spec) }
    },
  )
  useAssistantAction(
    "wc_send_request",
    {
      description: "Send a GET/HEAD request on screen (default: the active tab) on the selected environment and return the response (status, headers, body).",
      inputSchema: {
        type: "object",
        properties: { tab: { type: "string" }, maxChars: { type: "number", description: "Most body characters to return (default 20000)" } },
      },
    },
    (args) => runFromAssistant(args, false),
  )
  useAssistantAction(
    "wc_send_write_request",
    {
      description: "Send a POST/PATCH/PUT/DELETE request on screen (default: the active tab). Changes Windchill data. Returns the response.",
      inputSchema: { type: "object", properties: { tab: { type: "string" }, maxChars: { type: "number" } } },
      risk: "destructive",
    },
    (args) => runFromAssistant(args, true),
  )
  useAssistantAction(
    "wc_get_response",
    {
      description: "The last response of an open tab (default: the active one).",
      inputSchema: { type: "object", properties: { tab: { type: "string" }, maxChars: { type: "number" } } },
    },
    (args) => {
      const a = (args ?? {}) as { tab?: string; maxChars?: number }
      const t = targetTab(a.tab)
      if (!t.result) return { tab: t.key, response: null }
      return { tab: t.key, ...resultView(t.result, Math.min(Math.max(Number(a.maxChars) || 20_000, 500), 200_000)) }
    },
  )
  useAssistantAction(
    "wc_open_service",
    {
      description: "Open a catalog service in a new tab with its documented parameters, e.g. domain ProdMgmt, version v7, method GET, path /Parts.",
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" }, version: { type: "string" }, method: { type: "string" }, path: { type: "string" } },
        required: ["domain", "version", "method", "path"],
      },
    },
    async (args) => {
      const a = args as { domain: string; version: string; method: string; path: string }
      if (!envId) throw new Error("Pick a Windchill environment first.")
      const doc = await wcServiceDetail(envId, a.domain, a.version, a.method.toUpperCase(), a.path)
      const spec = specFromService(doc)
      const key = openTab({ title: a.path, spec, dirty: false, doc })
      return { tab: key, ...specView(spec), parameters: doc.parameters.map((p) => ({ name: p.name, in: p.in, required: p.required })) }
    },
  )
  useAssistantAction(
    "wc_select_tab",
    {
      description: "Show an open tab (by key) or switch the Windchill environment (by id or name).",
      inputSchema: { type: "object", properties: { tab: { type: "string" }, environment: { type: "string" } } },
    },
    (args) => {
      const a = (args ?? {}) as { tab?: string; environment?: string }
      if (a.environment) {
        const want = a.environment.toLowerCase()
        const e = envs.find((x) => x.enabled && (x.id === a.environment || x.name.toLowerCase() === want))
        if (!e) throw new Error(`No enabled environment "${a.environment}".`)
        setEnvId(e.id)
      }
      if (a.tab) setActive(targetTab(a.tab).key)
      return { ok: true }
    },
  )

  // ---- render -------------------------------------------------------------------------
  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* environment bar */}
      <div className={cn("flex items-center gap-2 border-b px-4 py-2", env?.protected && "bg-destructive/5")}>
        <span className="text-xs font-semibold">Windchill API</span>
        <select
          className="h-8 rounded-md border bg-transparent px-2 text-xs"
          value={envId}
          onChange={(e) => setEnvId(e.target.value)}
          title="Environment"
        >
          {envs.filter((e) => e.enabled).length === 0 && <option value="">No environment</option>}
          {envs
            .filter((e) => e.enabled)
            .map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
        </select>
        {env?.protected && (
          <Badge variant="destructive">
            <IconLock className="size-4" /> protected
          </Badge>
        )}
        {env && <span className="hidden truncate text-xs text-muted-foreground md:inline">{env.baseUrl}</span>}
        <Button variant="ghost" size="icon-sm" title="Manage environments" onClick={() => setEnvDialog(true)}>
          <IconSettings />
        </Button>

        <div className="ml-auto flex items-center gap-2 text-xs">
          {env && session && (
            <>
              {checking ? (
                <span className="flex items-center gap-2 text-muted-foreground">
                  <Spinner className="size-4" /> Checking login…
                </span>
              ) : session.loginOpen ? (
                <span className="flex items-center gap-2 text-warning">
                  <Spinner className="size-4" /> {session.message}
                </span>
              ) : sessionOk ? (
                <span className="flex items-center gap-2 text-success" title={session.message}>
                  <IconCircleCheckFilled className="size-4" /> Logged in
                </span>
              ) : (
                <span className="flex items-center gap-2 text-destructive">
                  <IconCircleXFilled className="size-4" /> {session.message}
                </span>
              )}
              {session.loginOpen ? (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    title="Clear the login window's cookies and start sign-in again"
                    onClick={() => wcLoginRestart(envId).then(setSession).catch((e) => toast.error(errorMessage(e)))}
                  >
                    <IconRefresh /> Restart sign-in
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => wcLoginCancel(envId).then(setSession)}>
                    Cancel login
                  </Button>
                </>
              ) : sessionOk ? (
                <>
                  <Button variant="ghost" size="icon-sm" title="Check login now" onClick={() => void refreshSession(true)}>
                    <IconRefresh />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="Log out (forget saved login)"
                    onClick={async () => {
                      if (await askConfirm(`Forget the saved login for ${env.name}?`, "Log out")) setSession(await wcSessionClear(envId))
                    }}
                  >
                    <IconLogout />
                  </Button>
                </>
              ) : (
                <Button size="sm" onClick={login}>
                  <IconLogin /> Log in
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      <ResizablePanelGroup id="wc-api" className="min-h-0 flex-1">
        <ResizablePanel id="sidebar" defaultSize="300px" minSize="220px" maxSize="520px" groupResizeBehavior="preserve-pixel-size" className="border-r">
          <Sidebar
            openTabs={tabs}
            activeTab={active}
            onSelectTab={setActive}
            onCloseTabs={(keys) => void closeTabs(keys)}
            env={env}
            sessionOk={sessionOk}
            collections={collections}
            activeRequestId={tab?.savedId ?? ""}
            historyVersion={historyVersion}
            onCollectionsChanged={loadCollections}
            onOpenService={(d, v, s) => void openService(d, v, s)}
            onOpenMetadata={(d, v) => void openMetadata(d, v)}
            onOpenRequest={openRequest}
            onRunCollection={setRunFor}
            onOpenHistory={(h) => void openHistory(h)}
          />
        </ResizablePanel>
        <ResizableHandle />
        <ResizablePanel id="main" className="flex min-w-0 flex-col">
          {/* request tabs */}
          <div className="flex items-stretch overflow-x-auto border-b">
            {tabs.map((t) => (
              <div
                key={t.key}
                className={cn(
                  "group flex max-w-56 shrink-0 cursor-pointer items-center gap-2 border-r px-2 py-2 text-xs",
                  t.key === active ? "bg-background shadow-[inset_0_-2px_0_var(--color-primary)]" : "bg-muted/30 text-muted-foreground hover:bg-muted/60",
                )}
                onClick={() => setActive(t.key)}
                onAuxClick={(e) => e.button === 1 && void closeTab(t.key)}
                title={t.spec.url}
              >
                <MethodTag method={t.spec.method} className="w-auto" />
                <span className={cn("truncate", !t.savedId && "italic")}>{t.title}</span>
                {t.running && <Spinner className="size-4" />}
                {t.dirty && <span className="size-2 shrink-0 rounded-full bg-warning" />}
                <button
                  type="button"
                  className="ml-auto rounded p-0 opacity-0 group-hover:opacity-100 hover:bg-muted"
                  onClick={(e) => {
                    e.stopPropagation()
                    void closeTab(t.key)
                  }}
                  aria-label="Close tab"
                >
                  <IconX className="size-4" />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="px-2 text-muted-foreground hover:text-foreground"
              title="New request"
              onClick={() => openTab({ title: "New request", spec: emptySpec(), dirty: false })}
            >
              <IconPlus className="size-4" />
            </button>
          </div>
          {tab ? (
            <RequestPane
              key={tab.key}
              tab={tab}
              env={env}
              envs={envs}
              onChange={(spec) =>
                updateTab(tab.key, (t) => ({ spec, dirty: true, title: t.savedId ? t.title : titleFor(spec) }))
              }
              onSend={() => void sendActive()}
              onCancel={() => tab.running && void wcCancel(tab.running)}
              onSave={(asNew) => void saveTab(tab, asNew)}
              onCompare={(id) => void compare(id)}
              onOpenMetadata={(d, v, fq) => void openMetadata(d, v, fq)}
              onView={(patch) => updateTab(tab.key, (t) => ({ view: { ...t.view, ...patch } }))}
            />
          ) : (
            <EmptyState env={env} sessionOk={sessionOk} onNew={() => openTab({ title: "New request", spec: emptySpec(), dirty: false })} />
          )}
        </ResizablePanel>
      </ResizablePanelGroup>

      <WcEnvironmentsDialog
        open={envDialog}
        onOpenChange={setEnvDialog}
        onChanged={() => {
          void loadEnvs()
        }}
      />
      {saveFor && (
        <SaveDialog
          tab={saveFor.tab}
          asNew={saveFor.asNew}
          collections={collections}
          onClose={() => setSaveFor(null)}
          onSaved={async (saved) => {
            updateTab(saveFor.tab.key, { savedId: saved.id, collectionId: saved.collectionId, title: saved.name, dirty: false })
            await loadCollections()
            setSaveFor(null)
            toast.success(`Saved ${saved.name}`)
          }}
        />
      )}
      {runFor && env && (
        <RunDialog
          collection={runFor}
          env={env}
          onClose={() => setRunFor(null)}
          onOpenResult={(r) =>
            openTab({
              title: r.requestName || titleFor({ ...emptySpec(), url: r.url }),
              spec: { method: r.method, url: r.url, query: [], headers: [], body: r.requestBody, extracts: [] },
              dirty: false,
              result: r,
            })
          }
          onFinished={() => {
            setHistoryVersion((v) => v + 1)
            void loadEnvs()
          }}
        />
      )}
    </div>
  )
}

function EmptyState({ env, sessionOk, onNew }: { env: WcEnvironment | undefined; sessionOk: boolean; onNew: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
      <div className="text-sm font-medium">Windchill REST workbench</div>
      <ol className="max-w-md space-y-2 text-left text-xs text-muted-foreground">
        <li>1. {env ? <>Environment <b>{env.name}</b> selected.</> : "Add an environment with its Windchill URL (gear icon)."}</li>
        <li>2. {sessionOk ? "Logged in with your SSO session." : "Press Log in and finish SSO in the browser window. No client id or secret needed."}</li>
        <li>3. Open a domain under APIs and pick a service, or start a blank request.</li>
        <li>4. Save requests into collections, chain them with Extract, run them in order.</li>
      </ol>
      <Button variant="outline" size="sm" onClick={onNew}>
        <IconPlus /> New request
      </Button>
    </div>
  )
}

function SaveDialog({
  tab,
  asNew,
  collections,
  onClose,
  onSaved,
}: {
  tab: Tab
  asNew: boolean
  collections: WcCollection[]
  onClose: () => void
  onSaved: (r: WcRequest) => Promise<void>
}) {
  const [name, setName] = useState(asNew ? `${tab.title} copy` : tab.savedId ? tab.title : tab.doc?.summary || tab.title)
  const [collectionId, setCollectionId] = useState(tab.collectionId || collections[0]?.id || "__new")
  const [newCollection, setNewCollection] = useState(tab.doc ? tab.doc.domain : "My requests")
  const [busy, setBusy] = useState(false)

  const save = async () => {
    setBusy(true)
    try {
      const cid = collectionId === "__new" ? await wcCollectionSave({ name: newCollection.trim() }) : collectionId
      const saved = await wcRequestSave({
        id: asNew ? "" : tab.savedId ?? "",
        collectionId: cid,
        name: name.trim(),
        ...tab.spec,
        notes: tab.doc ? `${tab.doc.domain} ${tab.doc.version}: ${tab.doc.summary}` : "",
        position: 0,
      })
      await onSaved(saved)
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
          <DialogTitle className="text-sm font-semibold">Save request</DialogTitle>
          <DialogDescription className="text-xs">Saved requests live in collections and can be run in order.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="space-y-2">
            <Label className="text-xs">Name</Label>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-2">
            <Label className="text-xs">Collection</Label>
            <select className="h-8 w-full rounded-md border bg-transparent px-2 text-xs" value={collectionId} onChange={(e) => setCollectionId(e.target.value)}>
              {collections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              <option value="__new">+ New collection…</option>
            </select>
            {collectionId === "__new" && <Input value={newCollection} onChange={(e) => setNewCollection(e.target.value)} placeholder="Collection name" />}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !name.trim() || (collectionId === "__new" && !newCollection.trim())}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function RunDialog({
  collection,
  env,
  onClose,
  onOpenResult,
  onFinished,
}: {
  collection: WcCollection
  env: WcEnvironment
  onClose: () => void
  onOpenResult: (r: RunResult) => void
  onFinished: () => void
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set(collection.requests.map((r) => r.id)))
  const [stopOnError, setStopOnError] = useState(true)
  const [results, setResults] = useState<RunResult[]>([])
  const [running, setRunning] = useState<string | null>(null)
  const [summary, setSummary] = useState<string>("")

  const chosen = collection.requests.filter((r) => picked.has(r.id))
  const writes = chosen.filter((r) => isWrite(r.method))

  const run = async () => {
    if (writes.length && env.protected) {
      const ok = await askConfirm(
        `${writes.length} request(s) change data on the PROTECTED environment "${env.name}": ${writes.map((w) => w.name).join(", ")}. Run?`,
        "Protected environment",
      )
      if (!ok) return
    }
    const jobId = newKey()
    setRunning(jobId)
    setResults([])
    setSummary("")
    const unlisten = await onRunStep((r) => setResults((rs) => [...rs, r]))
    try {
      const out = await wcCollectionRun(env.id, collection.id, { only: [...picked], stopOnError, jobId })
      setResults(out.results)
      setSummary(`${out.passed} passed · ${out.failed} failed${out.skipped.length ? ` · ${out.skipped.length} skipped` : ""}`)
    } catch (e) {
      const msg = errorMessage(e)
      setSummary(msg === "cancelled" ? "Stopped." : msg)
    } finally {
      unlisten()
      setRunning(null)
      onFinished()
    }
  }

  // Results arrive in run order, one per picked request.
  const ran = collection.requests.filter((r) => picked.has(r.id))
  const resultOf = new Map(results.map((r, i) => [ran[i]?.id, r]))

  return (
    <Dialog open onOpenChange={(o) => !o && !running && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">
            Run {collection.name} on {env.name}
          </DialogTitle>
          <DialogDescription className="text-xs">
            Requests run top to bottom. Values set by Extract are passed to the requests after them.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[50vh] overflow-y-auto rounded-md border">
          {collection.requests.map((r) => {
            const res = resultOf.get(r.id)
            return (
              <div key={r.id} className="flex items-center gap-2 border-b px-2 py-2 text-xs last:border-b-0">
                <Checkbox
                  checked={picked.has(r.id)}
                  disabled={!!running}
                  onCheckedChange={(on) =>
                    setPicked((s) => {
                      const n = new Set(s)
                      if (on) n.add(r.id)
                      else n.delete(r.id)
                      return n
                    })
                  }
                />
                <MethodTag method={r.method} />
                <span className="min-w-0 flex-1 truncate">{r.name}</span>
                {res ? (
                  <button type="button" className="flex items-center gap-2 hover:underline" onClick={() => onOpenResult(res)} title="Open result in a tab">
                    {res.extracted.length > 0 && <span className="text-xs text-sky-600">→ {res.extracted.map((x) => x.key).join(", ")}</span>}
                    <Badge variant={runOk(res) ? "success" : "destructive"}>{res.error && !res.status ? "error" : res.status}</Badge>
                    <span className="w-14 text-right text-muted-foreground">{res.durationMs} ms</span>
                  </button>
                ) : running && picked.has(r.id) ? (
                  <Spinner className="size-4" />
                ) : null}
              </div>
            )
          })}
        </div>
        {results.some((r) => r.error) && (
          <div className="max-h-24 overflow-y-auto text-xs text-destructive">
            {results.filter((r) => r.error).map((r) => (
              <div key={r.historyId}>
                {r.requestName}: {r.error}
              </div>
            ))}
          </div>
        )}
        <DialogFooter className="items-center sm:justify-between">
          <label className="flex items-center gap-2 text-xs">
            <Checkbox checked={stopOnError} onCheckedChange={(on) => setStopOnError(!!on)} disabled={!!running} />
            Stop at the first failure
          </label>
          <div className="flex items-center gap-2">
            {summary && <span className="text-xs text-muted-foreground">{summary}</span>}
            {running ? (
              <Button variant="destructive" size="sm" onClick={() => void wcCancel(running)}>
                Stop
              </Button>
            ) : (
              <>
                <Button variant="ghost" size="sm" onClick={onClose}>
                  Close
                </Button>
                <Button size="sm" onClick={() => void run()} disabled={chosen.length === 0}>
                  <IconPlayerPlay /> Run {chosen.length}
                </Button>
              </>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

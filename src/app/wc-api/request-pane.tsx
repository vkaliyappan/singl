"use client"

import { useMemo, useState } from "react"
import { toast } from "sonner"
import {
  IconAlertTriangle,
  IconArrowsDiff,
  IconCheck,
  IconCopy,
  IconDeviceFloppy,
  IconPlayerStop,
  IconSend,
  IconShieldCheck,
  IconVariable,
} from "@tabler/icons-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"
import {
  METHODS,
  isWrite,
  methodColor,
  runOk,
  type KeyValue,
  type RequestSpec,
  type RunResult,
  type ServiceDetail,
  type WcEnvironment,
} from "@/lib/windchill"
import { completeKey, completeValue, members } from "@/lib/wc-metadata"
import { setDragPins } from "@/lib/assistant/drag"
import { AiQueryBox } from "./ai-query"
import { resultPin } from "./pins"
import { CodeEditor, ExtractTable, KeyValueTable } from "./editors"
import { MetadataPanel, XmlMetadataView, useMetadata } from "./metadata"
import { keepEditorScroll, useKeptScroll } from "./view-state"

export type Tab = {
  key: string
  title: string
  spec: RequestSpec
  /** Saved request id, when it came from a collection. */
  savedId?: string
  collectionId?: string
  dirty: boolean
  doc?: ServiceDetail
  result?: RunResult
  compare?: RunResult
  running?: string
  /** `$metadata` tabs: the type to show first. */
  metaFocus?: string
  /** `$metadata` tabs: the type to scroll to in the XML response (`fq#n`). */
  xmlFocus?: string
  /** What the tab shows; kept on the tab so switching tabs does not reset it. */
  view?: TabView
}

export type TabView = {
  /** Request side: params, headers, body, extract, docs, metadata. */
  reqTab?: string
  /** Response side: body, headers, sent, vars. */
  respTab?: string
  /** Metadata view: types opened from the start type, and the search text. */
  metaTrail?: { base: string; types: string[] }
  metaSearch?: string
  /** `xmlFocus` already scrolled to (so coming back does not jump again). */
  xmlFocusDone?: string
  /** Definition highlighted in the XML. */
  xmlTarget?: string
}

const count = (rows: { enabled: boolean; key?: string; var?: string }[]) => rows.filter((r) => r.enabled && (r.key ?? r.var)).length

function pretty(body: string) {
  try {
    return JSON.stringify(JSON.parse(body), null, 2)
  } catch {
    return body
  }
}

/** Puts each tag on its own line, indented (good enough for EDMX). */
function prettyXml(xml: string) {
  let depth = 0
  return xml
    .replace(/>\s*</g, ">\n<")
    .split("\n")
    .map((line) => {
      const closes = line.startsWith("</")
      if (closes) depth = Math.max(0, depth - 1)
      const out = "  ".repeat(depth) + line
      // an opening tag that is not self-closing and not closed on the same line
      if (!closes && /^<[^!?]/.test(line) && !line.endsWith("/>") && !/<\/[^>]+>$/.test(line)) depth++
      return out
    })
    .join("\n")
}

function size(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`
}

/** `{name}` placeholders in the URL that have no path parameter row yet. */
function pathPlaceholders(url: string, query: KeyValue[]) {
  const have = new Set(query.filter((q) => q.in === "path").map((q) => q.key))
  return [...url.matchAll(/(?<!\{)\{([A-Za-z_][\w]*)\}(?!\})/g)].map((m) => m[1]).filter((n) => !have.has(n))
}

export function RequestPane({
  tab,
  env,
  envs,
  onChange,
  onSend,
  onCancel,
  onSave,
  onCompare,
  onOpenMetadata,
  onView,
}: {
  tab: Tab
  env: WcEnvironment | undefined
  envs: WcEnvironment[]
  onChange: (spec: RequestSpec) => void
  onSend: () => void
  onCancel: () => void
  onSave: (asNew: boolean) => void
  onCompare: (envId: string) => void
  /** Opens a domain's `$metadata` in a tab (reusing an open one), optionally on a type. */
  onOpenMetadata: (domain: string, version: string, fq?: string) => void
  onView: (patch: Partial<TabView>) => void
}) {
  const { spec } = tab
  const set = (patch: Partial<RequestSpec>) => onChange({ ...spec, ...patch })
  const missing = pathPlaceholders(spec.url, spec.query)
  const writes = isWrite(spec.method)
  const meta = useMetadata(env?.id, spec.url)
  const isMetadataUrl = /\/\$metadata\/?$/i.test(spec.url.split("?")[0])
  const view = tab.view ?? {}
  const reqTab = view.reqTab ?? (isMetadataUrl ? "metadata" : "params")
  const setReqTab = (v: string) => onView({ reqTab: v })
  const scroll = {
    params: useKeptScroll(`${tab.key}:params`),
    headers: useKeptScroll(`${tab.key}:headers`),
    extract: useKeptScroll(`${tab.key}:extract`),
    docs: useKeptScroll(`${tab.key}:docs`),
    metadata: useKeptScroll(`${tab.key}:metadata`),
  }

  /** Adds `name` to the `$select`/`$expand` row (creating and enabling it). */
  const addTo = (option: "$select" | "$expand", name: string) => {
    const i = spec.query.findIndex((q) => q.key.toLowerCase() === option && q.in !== "path")
    if (i < 0) return set({ query: [...spec.query, { key: option, value: name, enabled: true, in: "query" }] })
    const row = spec.query[i]
    const parts = row.value.split(",").map((x) => x.trim()).filter(Boolean)
    if (parts.some((x) => x === name || x.startsWith(`${name}(`))) return toast.info(`${name} is already in ${option}`)
    const query = spec.query.slice()
    query[i] = { ...row, enabled: true, value: [...parts, name].join(",") }
    set({ query })
  }
  const metaType = meta.model && meta.type ? meta.type.type : ""

  return (
    <ResizablePanelGroup id="wc-request" orientation="vertical" className="h-full">
      <ResizablePanel id="req" defaultSize="45%" minSize="120px" className="flex min-h-0 flex-col">
        {/* request line */}
        <form
          className="flex items-center gap-2 border-b p-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (!tab.running) onSend()
          }}
        >
          <select
            value={spec.method}
            onChange={(e) => set({ method: e.target.value })}
            className={cn("h-8 rounded-md border bg-transparent px-2 font-mono text-xs font-bold", methodColor(spec.method))}
          >
            {METHODS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <input
            value={spec.url}
            onChange={(e) => set({ url: e.target.value })}
            spellCheck={false}
            placeholder="{{odata}}/v5/ProdMgmt/Parts"
            className="h-8 min-w-0 flex-1 rounded-md border bg-input/20 px-2 font-mono text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 dark:bg-input/30"
          />
          {tab.running ? (
            <Button type="button" variant="destructive" size="lg" onClick={onCancel}>
              <IconPlayerStop /> Cancel
            </Button>
          ) : (
            <Button type="submit" size="lg" disabled={!env} title="Send (Ctrl+Enter)">
              <IconSend /> Send
            </Button>
          )}
          <Button type="button" variant="outline" size="lg" onClick={() => onSave(false)} title="Save (Ctrl+S)">
            <IconDeviceFloppy />
            {tab.savedId ? "Save" : "Save…"}
            {tab.dirty && tab.savedId && <span className="size-2 rounded-full bg-warning" />}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button type="button" variant="ghost" size="icon-lg" title="Run on another environment and compare" />}
            >
              <IconArrowsDiff />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56 text-xs">
              <DropdownMenuLabel className="text-xs">Compare with…</DropdownMenuLabel>
              {envs.filter((e) => e.id !== env?.id && e.enabled).map((e) => (
                <DropdownMenuItem key={e.id} onClick={() => onCompare(e.id)}>
                  {e.name}
                  {e.protected && <Badge variant="destructive" className="ml-auto">protected</Badge>}
                </DropdownMenuItem>
              ))}
              {tab.savedId && (
                <DropdownMenuItem onClick={() => onSave(true)}>
                  <IconDeviceFloppy className="size-4" /> Save as new…
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </form>
        {(writes || missing.length > 0) && (
          <div className="flex flex-wrap gap-x-4 gap-y-2 border-b bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
            {writes && (
              <span className="flex items-center gap-2">
                <IconShieldCheck className="size-4 text-success" />
                CSRF_NONCE is added automatically
                {env?.protected && <b className="text-destructive"> · {env.name} is protected: you will be asked first</b>}
              </span>
            )}
            {missing.length > 0 && (
              <span className="flex items-center gap-2 text-warning">
                <IconAlertTriangle className="size-4" />
                URL has {missing.map((m) => `{${m}}`).join(", ")} without a path parameter.
                <button
                  type="button"
                  className="underline"
                  onClick={() => set({ query: [...spec.query, ...missing.map((m) => ({ key: m, value: "", enabled: true, in: "path" }))] })}
                >
                  Add
                </button>
              </span>
            )}
          </div>
        )}

        <Tabs value={reqTab} onValueChange={(v) => setReqTab(String(v))} className="flex min-h-0 flex-1 flex-col gap-0">
          <TabsList variant="line" className="px-2">
            <TabsTrigger value="params" className="text-xs">
              Params {count(spec.query) > 0 && <Badge variant="secondary">{count(spec.query)}</Badge>}
            </TabsTrigger>
            <TabsTrigger value="headers" className="text-xs">
              Headers {count(spec.headers) > 0 && <Badge variant="secondary">{count(spec.headers)}</Badge>}
            </TabsTrigger>
            <TabsTrigger value="body" className="text-xs">
              Body {spec.body.trim() && <span className="size-2 rounded-full bg-primary" />}
            </TabsTrigger>
            <TabsTrigger value="extract" className="text-xs">
              Extract {count(spec.extracts) > 0 && <Badge variant="secondary">{count(spec.extracts)}</Badge>}
            </TabsTrigger>
            {tab.doc && (
              <TabsTrigger value="docs" className="text-xs">
                Docs
              </TabsTrigger>
            )}
            <TabsTrigger value="metadata" className="text-xs" title="OData $metadata of the URL's domain">
              Metadata {meta.loading && <Spinner className="size-4" />}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="params" className="min-h-0 flex-1 overflow-y-auto p-2" {...scroll.params}>
            <AiQueryBox spec={spec} model={meta.model} type={metaType} onApply={set} />
            <KeyValueTable
              rows={spec.query}
              onChange={(query) => set({ query })}
              showIn
              placeholderKey="$filter"
              suggestKey={(row, text) => (row.in === "path" ? null : completeKey(text))}
              suggestValue={(row, text, cursor) =>
                meta.model && metaType && row.in !== "path" ? completeValue(meta.model, metaType, row.key, text, cursor) : null
              }
            />
            <p className="mt-2 text-xs text-muted-foreground">
              Path rows fill <code>{"{name}"}</code> in the URL. Values can use <code>{"{{variables}}"}</code>.{" "}
              {meta.model && metaType ? (
                <>
                  <code>$select</code>, <code>$expand</code>, <code>$filter</code> and <code>$orderby</code> suggest from{" "}
                  <button type="button" className="font-mono underline" onClick={() => setReqTab("metadata")}>
                    {metaType.slice(metaType.lastIndexOf(".") + 1)}
                  </button>{" "}
                  ({members(meta.model, metaType).props.length} properties) · Ctrl+Space
                </>
              ) : meta.model && meta.target?.path ? (
                <span>The URL path does not resolve to an entity type, so there are no property suggestions.</span>
              ) : null}
            </p>
          </TabsContent>
          <TabsContent value="headers" className="min-h-0 flex-1 overflow-y-auto p-2" {...scroll.headers}>
            <KeyValueTable rows={spec.headers} onChange={(headers) => set({ headers })} placeholderKey="Prefer" />
            <p className="mt-2 text-xs text-muted-foreground">
              Your SSO cookies and <code>Accept: application/json</code> are sent for you. A <code>CSRF_NONCE</code> row overrides the automatic one.
            </p>
          </TabsContent>
          <TabsContent value="body" className="min-h-0 flex-1">
            <CodeEditor value={spec.body} onChange={(body) => set({ body })} onMount={(ed) => keepEditorScroll(ed, `${tab.key}:reqbody`)} />
          </TabsContent>
          <TabsContent value="extract" className="min-h-0 flex-1 overflow-y-auto p-2" {...scroll.extract}>
            <ExtractTable rows={spec.extracts} onChange={(extracts) => set({ extracts })} />
          </TabsContent>
          {tab.doc && (
            <TabsContent value="docs" className="min-h-0 flex-1 overflow-y-auto p-4" {...scroll.docs}>
              <ServiceDocs doc={tab.doc} />
            </TabsContent>
          )}
          <TabsContent value="metadata" className="min-h-0 flex-1 overflow-y-auto p-4" {...scroll.metadata}>
            <MetadataPanel
              meta={meta}
              focus={isMetadataUrl ? tab.metaFocus : undefined}
              trail={view.metaTrail}
              onTrail={(metaTrail) => onView({ metaTrail })}
              search={view.metaSearch ?? ""}
              onSearch={(metaSearch) => onView({ metaSearch })}
              onAddSelect={(n) => addTo("$select", n)}
              onAddExpand={(n) => addTo("$expand", n)}
              onOpenDomain={onOpenMetadata}
            />
          </TabsContent>
        </Tabs>
      </ResizablePanel>
      <ResizableHandle />
      <ResizablePanel id="resp" minSize="120px" className="flex min-h-0 flex-col">
        {tab.running && !tab.result ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
            <Spinner className="size-4" /> Sending…
          </div>
        ) : tab.compare && tab.result ? (
          <div className="grid min-h-0 flex-1 grid-cols-2 divide-x">
            <ResponseView result={tab.result} compact />
            <ResponseView result={tab.compare} compact />
          </div>
        ) : tab.result ? (
          <ResponseView
            result={tab.result}
            scrollKey={`${tab.key}:resp:${tab.result.historyId}`}
            respTab={view.respTab}
            onRespTab={(respTab) => onView({ respTab })}
            xml={{
              focus: tab.xmlFocus,
              focusDone: view.xmlFocusDone,
              target: view.xmlTarget,
              onViewed: onView,
              onOpenType: onOpenMetadata,
            }}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <IconSend className="size-6 opacity-40" />
            Send the request to see the response.
            <span className="text-xs">Ctrl+Enter sends · Ctrl+S saves</span>
          </div>
        )}
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}

function ServiceDocs({ doc }: { doc: ServiceDetail }) {
  return (
    <div className="space-y-4 text-xs">
      <div>
        <div className="flex items-center gap-2">
          <span className={cn("font-mono font-bold", methodColor(doc.method))}>{doc.method}</span>
          <span className="font-mono">{doc.path}</span>
        </div>
        <p className="mt-2 text-muted-foreground">
          {doc.description || doc.summary} · {doc.domain} {doc.version}
        </p>
      </div>
      {doc.parameters.length > 0 && (
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="py-2 font-medium">Parameter</th>
              <th className="font-medium">In</th>
              <th className="font-medium">Type</th>
              <th className="font-medium">Description</th>
            </tr>
          </thead>
          <tbody>
            {doc.parameters.map((p) => (
              <tr key={p.name} className="border-t">
                <td className="py-2 font-mono">
                  {p.name}
                  {p.required && <span className="text-destructive">*</span>}
                </td>
                <td>{p.in}</td>
                <td>{p.type}</td>
                <td className="text-muted-foreground">{p.description}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {doc.bodySchema != null && <SchemaBlock title="Request body schema" value={doc.bodySchema} />}
      {doc.responseSchema != null && <SchemaBlock title="Response schema" value={doc.responseSchema} />}
    </div>
  )
}

function SchemaBlock({ title, value }: { title: string; value: unknown }) {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" className="text-xs font-medium underline-offset-2 hover:underline" onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} {title}
      </button>
      {open && <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-xs">{JSON.stringify(value, null, 2)}</pre>}
    </div>
  )
}

function StatusBadge({ r }: { r: RunResult }) {
  if (r.error && !r.status) return <Badge variant="destructive">Error</Badge>
  if (r.sessionExpired) return <Badge variant="destructive">Session expired</Badge>
  const v = r.status >= 500 ? "destructive" : r.status >= 400 ? "warning" : "success"
  return (
    <Badge variant={v}>
      {r.status} {r.statusText}
    </Badge>
  )
}

export function ResponseView({
  result: r,
  compact = false,
  scrollKey,
  respTab,
  onRespTab,
  xml: xmlNav,
}: {
  result: RunResult
  compact?: boolean
  /** Keeps the body/headers scroll position under this key (tab + response). */
  scrollKey?: string
  /** Controlled response sub-tab; uncontrolled when not given. */
  respTab?: string
  onRespTab?: (v: string) => void
  /** `$metadata` bodies: clickable types and where to scroll. */
  xml?: {
    focus?: string
    focusDone?: string
    target?: string
    onViewed: (patch: { xmlFocusDone?: string; xmlTarget?: string }) => void
    onOpenType: (domain: string, version: string, fq: string) => void
  }
}) {
  const headersScroll = useKeptScroll(`${scrollKey ?? ""}:headers`)
  const sentScroll = useKeptScroll(`${scrollKey ?? ""}:sent`)
  const body = useMemo(() => pretty(r.body), [r.body])
  const isJson = body !== r.body || r.body.trim().startsWith("{") || r.body.trim().startsWith("[")
  const isXml = !isJson && /^\s*<\?xml|^\s*<edmx:/i.test(r.body)
  const isHtml = !isJson && !isXml && /^\s*</.test(r.body)
  const xml = useMemo(() => (isXml ? prettyXml(r.body) : ""), [isXml, r.body])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className="flex cursor-grab flex-wrap items-center gap-2 border-b px-4 py-2 text-xs active:cursor-grabbing"
        draggable
        onDragStart={(e) => setDragPins(e, [resultPin(r.requestName || `${r.method} ${r.url}`, r)])}
        title="Drag onto the assistant to add this response to the chat"
      >
        {compact && <span className="font-medium">{r.envName}</span>}
        <StatusBadge r={r} />
        <span className="text-muted-foreground">{r.durationMs} ms</span>
        <span className="text-muted-foreground">{size(new Blob([r.body]).size)}</span>
        {r.csrfAdded && (
          <span className="flex items-center gap-0 text-success" title="CSRF_NONCE was added automatically">
            <IconShieldCheck className="size-4" /> CSRF
          </span>
        )}
        {r.extracted.length > 0 && (
          <span className="flex items-center gap-0 text-sky-600 dark:text-sky-400" title={r.extracted.map((x) => `${x.key} = ${x.value}`).join("\n")}>
            <IconVariable className="size-4" /> set {r.extracted.map((x) => x.key).join(", ")}
          </span>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          title="Copy body"
          onClick={() => navigator.clipboard.writeText(body).then(() => toast.success("Copied"))}
        >
          <IconCopy />
        </Button>
      </div>
      {(r.error || r.extractErrors.length > 0) && (
        <div className="border-b bg-destructive/5 px-4 py-2 text-xs text-destructive">
          {r.error && <div className="flex items-start gap-2"><IconAlertTriangle className="mt-px size-4 shrink-0" />{r.error}</div>}
          {r.extractErrors.map((e) => (
            <div key={e}>Extract: {e}</div>
          ))}
        </div>
      )}
      <Tabs
        {...(onRespTab ? { value: respTab === "vars" && !r.extracted.length ? "body" : respTab ?? "body", onValueChange: (v: unknown) => onRespTab(String(v)) } : { defaultValue: "body" })}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <TabsList variant="line" className="px-2">
          <TabsTrigger value="body" className="text-xs">Body</TabsTrigger>
          <TabsTrigger value="headers" className="text-xs">Headers <Badge variant="secondary">{r.headers.length}</Badge></TabsTrigger>
          <TabsTrigger value="sent" className="text-xs">Request</TabsTrigger>
          {r.extracted.length > 0 && <TabsTrigger value="vars" className="text-xs">Variables</TabsTrigger>}
        </TabsList>
        <TabsContent value="body" className="min-h-0 flex-1">
          {r.body ? (
            isHtml ? (
              <iframe title="HTML response" sandbox="" srcDoc={r.body} className="h-full w-full bg-white" />
            ) : isXml ? (
              xmlNav ? (
                <XmlMetadataView xml={xml} scrollKey={scrollKey ? `${scrollKey}:body` : undefined} {...xmlNav} />
              ) : (
                <CodeEditor value={xml} language="xml" readOnly />
              )
            ) : (
              <CodeEditor
                value={body}
                language={isJson ? "json" : "plaintext"}
                readOnly
                onMount={scrollKey ? (ed) => keepEditorScroll(ed, `${scrollKey}:body`) : undefined}
              />
            )
          ) : (
            <p className="p-4 text-xs text-muted-foreground">{runOk(r) ? "No body." : "No response."}</p>
          )}
        </TabsContent>
        <TabsContent value="headers" className="min-h-0 flex-1 overflow-y-auto p-2" {...(scrollKey ? headersScroll : {})}>
          <Pairs rows={r.headers} />
        </TabsContent>
        <TabsContent value="sent" className="min-h-0 flex-1 overflow-y-auto p-2 text-xs" {...(scrollKey ? sentScroll : {})}>
          <div className="mb-2 font-mono text-xs break-all">
            <span className={cn("font-bold", methodColor(r.method))}>{r.method}</span> {r.url}
          </div>
          <Pairs rows={r.requestHeaders} />
          {r.requestBody && <pre className="mt-2 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-xs">{pretty(r.requestBody)}</pre>}
        </TabsContent>
        <TabsContent value="vars" className="min-h-0 flex-1 overflow-y-auto p-2">
          <Pairs rows={r.extracted} icon />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Pairs({ rows, icon = false }: { rows: KeyValue[]; icon?: boolean }) {
  if (!rows.length) return <p className="text-xs text-muted-foreground">None.</p>
  return (
    <table className="w-full text-xs">
      <tbody>
        {rows.map((h, i) => (
          <tr key={i} className="border-t first:border-t-0">
            <td className="w-1/3 py-2 pr-2 align-top font-mono font-medium">
              {icon && <IconCheck className="mr-2 inline size-4 text-success" />}
              {h.key}
            </td>
            <td className="py-2 font-mono break-all text-muted-foreground">{h.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

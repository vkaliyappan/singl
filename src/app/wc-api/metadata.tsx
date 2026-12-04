"use client"

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { toast } from "sonner"
import { IconArrowLeft, IconCopy, IconRefresh, IconSearch } from "@tabler/icons-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { errorMessage } from "@/lib/settings"
import type { OnMount } from "@monaco-editor/react"
import { cn } from "@/lib/utils"
import { CodeEditor } from "./editors"
import { hasKeptScroll, keepEditorScroll } from "./view-state"
import {
  boundOperations,
  derivedTypes,
  foreignDomain,
  lineage,
  loadModel,
  members,
  resolvePath,
  urlTarget,
  type Completion,
  type CompletionItem,
  type EdmModel,
} from "@/lib/wc-metadata"

// ---- loading ----------------------------------------------------------------------------

export type MetadataState = {
  model: EdmModel | null
  loading: boolean
  error: string
  /** Domain/version from the URL, when there is one. */
  target: ReturnType<typeof urlTarget>
  /** The entity type the URL addresses, when it resolves. */
  type: { type: string; collection: boolean } | null
  refresh: () => void
}

/** The `$metadata` model for the domain in `url` (loaded once per environment and domain). */
export function useMetadata(envId: string | undefined, url: string): MetadataState {
  const target = useMemo(() => urlTarget(url), [url])
  const key = envId && target ? `${envId}|${target.domain}|${target.version}` : ""
  // the last finished load; loading = it is not for the current key/nonce yet
  const [done, setDone] = useState<{ key: string; nonce: number; model: EdmModel | null; error: string }>({
    key: "",
    nonce: 0,
    model: null,
    error: "",
  })
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!key || !envId || !target) return
    let live = true
    loadModel(envId, target.domain, target.version, nonce > 0)
      .then((model) => live && setDone({ key, nonce, model, error: "" }))
      .catch((e) => live && setDone({ key, nonce, model: null, error: errorMessage(e) }))
    return () => {
      live = false
    }
    // target is derived from key; nonce forces a refresh
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce])

  const mine = done.key === key
  const model = mine ? done.model : null
  const type = useMemo(() => (model && target ? resolvePath(model, target.path) : null), [model, target])
  return {
    model,
    loading: !!key && (!mine || done.nonce !== nonce),
    error: mine && done.nonce === nonce ? done.error : "",
    target,
    type,
    refresh: () => setNonce((n) => n + 1),
  }
}

// ---- autocomplete input ----------------------------------------------------------------------

const KIND_COLOR: Record<CompletionItem["kind"], string> = {
  prop: "text-sky-600 dark:text-sky-400",
  nav: "text-violet-600 dark:text-violet-400",
  option: "text-amber-600 dark:text-amber-400",
  keyword: "text-emerald-600 dark:text-emerald-400",
  func: "text-pink-600 dark:text-pink-400",
  value: "text-orange-600 dark:text-orange-400",
}
const KIND_LETTER: Record<CompletionItem["kind"], string> = { prop: "P", nav: "N", option: "$", keyword: "K", func: "ƒ", value: "V" }

/**
 * A plain input with a suggestion list. `suggest(text, cursor)` returns what to
 * offer; picking one replaces `from..to`. Ctrl+Space opens it on demand.
 */
export function AutocompleteInput({
  value,
  onChange,
  suggest,
  className,
  ...rest
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> & {
  value: string
  onChange: (v: string) => void
  suggest?: (text: string, cursor: number) => Completion | null
}) {
  const ref = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [comp, setComp] = useState<Completion | null>(null)
  const [sel, setSel] = useState(0)
  const [rect, setRect] = useState<DOMRect | null>(null)

  const open = (text: string, cursor: number) => {
    const c = suggest?.(text, cursor) ?? null
    setComp(c && c.items.length ? c : null)
    setSel(0)
    if (c && ref.current) setRect(ref.current.getBoundingClientRect())
  }
  const close = () => setComp(null)

  const pick = (item: CompletionItem) => {
    if (!comp) return
    const next = value.slice(0, comp.from) + item.insert + value.slice(comp.to)
    const caret = comp.from + item.insert.length
    onChange(next)
    requestAnimationFrame(() => {
      ref.current?.setSelectionRange(caret, caret)
      // keep suggesting after `Nav(` / `$select=` etc.
      if (/[(=,;]$/.test(item.insert)) open(next, caret)
    })
    close()
  }

  useLayoutEffect(() => {
    listRef.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" })
  }, [sel])

  useEffect(() => {
    if (!comp) return
    const reposition = () => ref.current && setRect(ref.current.getBoundingClientRect())
    window.addEventListener("resize", reposition)
    window.addEventListener("scroll", reposition, true)
    return () => {
      window.removeEventListener("resize", reposition)
      window.removeEventListener("scroll", reposition, true)
    }
  }, [comp])

  return (
    <>
      <input
        {...rest}
        ref={ref}
        value={value}
        spellCheck={false}
        autoComplete="off"
        className={className}
        onChange={(e) => {
          onChange(e.target.value)
          open(e.target.value, e.target.selectionStart ?? e.target.value.length)
        }}
        onFocus={(e) => {
          rest.onFocus?.(e)
          if (!value) open("", 0)
        }}
        onBlur={(e) => {
          rest.onBlur?.(e)
          close()
        }}
        onClick={(e) => open(value, e.currentTarget.selectionStart ?? value.length)}
        onKeyDown={(e) => {
          if (e.key === " " && e.ctrlKey) {
            e.preventDefault()
            return open(value, e.currentTarget.selectionStart ?? value.length)
          }
          if (!comp) return rest.onKeyDown?.(e)
          if (e.key === "ArrowDown") setSel((s) => (s + 1) % comp.items.length)
          else if (e.key === "ArrowUp") setSel((s) => (s - 1 + comp.items.length) % comp.items.length)
          else if (e.key === "Enter" || e.key === "Tab") pick(comp.items[sel])
          else if (e.key === "Escape") close()
          else return rest.onKeyDown?.(e)
          e.preventDefault()
          e.stopPropagation()
        }}
      />
      {comp &&
        rect &&
        createPortal(
          <div
            ref={listRef}
            role="listbox"
            className="fixed z-50 max-h-64 min-w-56 overflow-y-auto rounded-md border bg-popover p-0 text-popover-foreground shadow-md"
            style={{ left: rect.left, top: rect.bottom + 2, width: Math.max(rect.width, 280) }}
            onMouseDown={(e) => e.preventDefault()}
          >
            {comp.items.slice(0, 200).map((it, i) => (
              <div
                key={`${it.kind}-${it.label}`}
                data-i={i}
                role="option"
                aria-selected={i === sel}
                className={cn(
                  "flex cursor-default items-center gap-2 rounded-sm px-2 py-0 font-mono text-xs",
                  i === sel && "bg-accent text-accent-foreground",
                  it.dim && "opacity-50",
                )}
                onMouseEnter={() => setSel(i)}
                onClick={() => pick(it)}
              >
                <span className={cn("w-4 text-center text-xs font-bold", KIND_COLOR[it.kind])}>{KIND_LETTER[it.kind]}</span>
                <span className="truncate">{it.label}</span>
                {it.detail && <span className="ml-auto truncate pl-4 font-sans text-xs text-muted-foreground">{it.detail}</span>}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  )
}

// ---- metadata browser -----------------------------------------------------------------------

const short = (t: string, ns: string) => t.replace(/^Edm\./, "").replace(`${ns}.`, "")

/** Browse the domain's entity sets, types and operations; starts on the URL's type. */
export function MetadataPanel({
  meta,
  focus,
  trail: keptTrail,
  onTrail,
  search,
  onSearch: setSearch,
  onAddSelect,
  onAddExpand,
  onOpenDomain,
}: {
  meta: MetadataState
  /** Type to show first (a `$metadata` tab opened on a type from another domain). */
  focus?: string
  /** Browse trail and search text, kept by the caller (they outlive tab switches). */
  trail?: { base: string; types: string[] }
  onTrail: (t: { base: string; types: string[] }) => void
  search: string
  onSearch: (q: string) => void
  onAddSelect: (name: string) => void
  onAddExpand: (name: string) => void
  /** Opens another domain's `$metadata` (in its own tab), on `fq`. */
  onOpenDomain: (domain: string, version: string, fq?: string) => void
}) {
  const { model, loading, error, target, type } = meta
  // the browse trail belongs to the start type; a new one starts it over
  const base = focus || type?.type || ""
  const picked = keptTrail?.base === base ? keptTrail.types : []
  const setPicked = (f: (p: string[]) => string[]) => onTrail({ base, types: f(picked) })
  const current = picked[picked.length - 1] ?? base

  if (!target)
    return (
      <p className="text-xs text-muted-foreground">
        Put a domain in the URL, e.g. <code>{"{{odata}}/v5/ProdMgmt/Parts"}</code>, to see its metadata.
      </p>
    )
  if (loading && !model)
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-4" /> Loading {target.domain} {target.version} metadata…
      </div>
    )
  if (error)
    return (
      <div className="space-y-2 text-xs">
        <p className="text-destructive">{error}</p>
        <Button size="sm" variant="outline" onClick={meta.refresh}>
          <IconRefresh /> Retry
        </Button>
      </div>
    )
  if (!model) return null

  const go = (fq: string) => {
    setSearch("")
    const other = foreignDomain(model, fq)
    if (other) return onOpenDomain(other.domain, other.version, fq)
    setPicked((p) => [...p, fq])
  }
  const ns = model.namespace

  return (
    <div className="space-y-4 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {picked.length > 0 && (
          <Button variant="ghost" size="icon-xs" title="Back" onClick={() => setPicked((p) => p.slice(0, -1))}>
            <IconArrowLeft />
          </Button>
        )}
        <div className="relative min-w-40 flex-1">
          <IconSearch className="absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={`Search ${model.types.size} types, ${model.sets.size} entity sets…`}
            className="h-8 w-full rounded-md border bg-transparent pr-2 pl-8 text-xs outline-none focus-visible:border-ring"
          />
        </div>
        <span className="text-xs text-muted-foreground">
          {model.domain} {model.version}
          {type && (
            <>
              {" · URL → "}
              <button type="button" className="font-mono underline-offset-2 hover:underline" onClick={() => setPicked(() => [])}>
                {short(type.type, ns)}
                {type.collection && "[]"}
              </button>
            </>
          )}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          title="Copy $metadata XML"
          onClick={() => navigator.clipboard.writeText(model.xml).then(() => toast.success("Metadata XML copied"))}
        >
          <IconCopy />
        </Button>
        <Button variant="ghost" size="icon-xs" title="Fetch metadata again" onClick={meta.refresh} disabled={loading}>
          {loading ? <Spinner className="size-4" /> : <IconRefresh />}
        </Button>
      </div>
      {model.missing.length > 0 && (
        <p className="text-xs text-amber-700 dark:text-amber-400">Could not load referenced metadata: {model.missing.join(", ")}</p>
      )}

      {search.trim() ? (
        <SearchResults model={model} q={search.trim()} onPick={go} />
      ) : current && model.types.has(current) ? (
        <TypeView
          model={model}
          fq={current}
          isUrlType={!picked.length && !focus && !!type}
          onGo={go}
          onAddSelect={onAddSelect}
          onAddExpand={onAddExpand}
        />
      ) : (
        <EntitySets model={model} onPick={go} />
      )}
    </div>
  )
}

function EntitySets({ model, onPick }: { model: EdmModel; onPick: (fq: string) => void }) {
  const sets = [...model.sets.values()].sort((a, b) => a.name.localeCompare(b.name))
  return (
    <div>
      <div className="mb-2 font-medium">Entity sets</div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-x-4">
        {sets.map((s) => (
          <button
            key={s.name}
            type="button"
            className="flex items-center gap-2 truncate py-0 text-left font-mono text-xs hover:underline"
            onClick={() => onPick(s.type)}
            title={s.type}
          >
            {s.name}
            {s.singleton && <Badge variant="secondary">singleton</Badge>}
          </button>
        ))}
      </div>
    </div>
  )
}

function SearchResults({ model, q, onPick }: { model: EdmModel; q: string; onPick: (fq: string) => void }) {
  const needle = q.toLowerCase()
  const hits = useMemo(() => {
    const out: { label: string; detail: string; fq: string }[] = []
    for (const s of model.sets.values()) if (s.name.toLowerCase().includes(needle)) out.push({ label: s.name, detail: "entity set", fq: s.type })
    for (const t of model.types.values()) {
      if (t.fq.toLowerCase().includes(needle)) out.push({ label: t.fq, detail: t.kind, fq: t.fq })
      for (const p of t.props)
        if (p.name.toLowerCase().includes(needle)) out.push({ label: `${t.name}.${p.name}`, detail: `property · ${p.type}`, fq: t.fq })
    }
    return out.slice(0, 300)
  }, [model, needle])
  if (!hits.length) return <p className="text-muted-foreground">Nothing matches “{q}”.</p>
  return (
    <div className="divide-y">
      {hits.map((h, i) => (
        <button key={i} type="button" className="flex w-full items-center gap-2 py-2 text-left hover:bg-muted/40" onClick={() => onPick(h.fq)}>
          <span className="font-mono text-xs">{h.label}</span>
          <span className="ml-auto text-xs text-muted-foreground">{h.detail}</span>
        </button>
      ))}
    </div>
  )
}

function TypeView({
  model,
  fq,
  isUrlType,
  onGo,
  onAddSelect,
  onAddExpand,
}: {
  model: EdmModel
  fq: string
  isUrlType: boolean
  onGo: (fq: string) => void
  onAddSelect: (name: string) => void
  onAddExpand: (name: string) => void
}) {
  const t = model.types.get(fq)!
  const chain = lineage(model, fq)
  const { props, navs } = members(model, fq)
  const derived = derivedTypes(model, fq)
  const ops = boundOperations(model, fq)
  const ns = model.namespace
  const link = (to: string, label = short(to, ns)) => {
    const other = foreignDomain(model, to)
    return model.types.has(to) || other ? (
      <button
        type="button"
        className={cn("font-mono underline-offset-2 hover:underline", other && "text-sky-700 dark:text-sky-400")}
        title={other ? `Open ${other.domain} ${other.version} metadata in a new tab` : undefined}
        onClick={() => onGo(to)}
      >
        {label}
        {other && <span className="ml-0 font-sans text-xs text-muted-foreground">↗{other.domain}</span>}
      </button>
    ) : (
      <span className="font-mono">{label}</span>
    )
  }

  return (
    <div className="space-y-4">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-semibold">{t.fq}</span>
          <Badge variant="secondary">{t.kind}</Badge>
          {t.operations && <span className="text-xs text-muted-foreground">{t.operations}</span>}
        </div>
        {chain.length > 1 && (
          <div className="mt-0 text-xs text-muted-foreground">
            extends{" "}
            {chain.slice(1).map((b, i) => (
              <span key={b.fq}>
                {i > 0 && " → "}
                {link(b.fq)}
              </span>
            ))}
          </div>
        )}
        {t.description && <p className="mt-2 text-muted-foreground">{t.description}</p>}
        {isUrlType && <p className="mt-2 text-xs text-muted-foreground">Click a property to add it to $select, a navigation to $expand.</p>}
      </div>

      <table className="w-full text-xs">
        <thead className="text-left text-muted-foreground">
          <tr>
            <th className="py-2 font-medium">Property ({props.length})</th>
            <th className="font-medium">Type</th>
            <th className="font-medium">Flags</th>
          </tr>
        </thead>
        <tbody>
          {props.map((p) => (
            <tr key={p.name} className="border-t" title={p.description || undefined}>
              <td className="py-0 font-mono">
                {isUrlType ? (
                  <button type="button" className="underline-offset-2 hover:underline" onClick={() => onAddSelect(p.name)}>
                    {p.name}
                  </button>
                ) : (
                  p.name
                )}
                {t.keys.includes(p.name) && <span className="ml-2 text-amber-600">key</span>}
                {p.from !== fq && <span className="ml-2 text-xs text-muted-foreground">({short(p.from, ns)})</span>}
              </td>
              <td className="font-mono text-muted-foreground">
                {p.type.startsWith("Edm.") ? short(p.type, ns) : link(p.type.replace(/^Collection\((.*)\)$/, "$1"), short(p.type, ns))}
                {!p.nullable && <span className="text-destructive">*</span>}
              </td>
              <td className="space-x-2 text-xs text-muted-foreground">
                {p.readOnly && <span>read-only</span>}
                {!p.filterable && <span>no-filter</span>}
                {!p.sortable && <span>no-sort</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {navs.length > 0 && (
        <table className="w-full text-xs">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="py-2 font-medium">Navigation ({navs.length})</th>
              <th className="font-medium">Target</th>
            </tr>
          </thead>
          <tbody>
            {navs.map((n) => (
              <tr key={n.name} className="border-t" title={n.description || undefined}>
                <td className="py-0 font-mono">
                  {isUrlType ? (
                    <button type="button" className="underline-offset-2 hover:underline" onClick={() => onAddExpand(n.name)}>
                      {n.name}
                    </button>
                  ) : (
                    n.name
                  )}
                </td>
                <td className="text-muted-foreground">
                  {link(n.type)}
                  {n.collection && "[]"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {derived.length > 0 && (
        <div className="text-xs">
          <span className="font-medium">Derived types: </span>
          {derived.map((d, i) => (
            <span key={d.fq}>
              {i > 0 && ", "}
              {link(d.fq)}
            </span>
          ))}
        </div>
      )}

      {ops.length > 0 && (
        <div className="text-xs">
          <div className="mb-2 font-medium">Bound actions & functions ({ops.length})</div>
          {ops.map((o, i) => (
            // OData overloads share a name (same binding, different parameters), so the index keeps keys unique
            <div key={`${o.fq}-${o.bindingType}-${o.bindingCollection}-${i}`} className="font-mono" title={o.description || undefined}>
              <span className={o.kind === "action" ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"}>
                {o.kind === "action" ? "POST" : "GET"}
              </span>{" "}
              {o.bindingCollection ? "[]" : ""}/{o.fq}({o.params.map((p) => p.name).join(", ")})
              {o.returnType && <span className="text-muted-foreground"> → {short(o.returnType, ns)}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---- clickable $metadata XML ----------------------------------------------------------------------

type XmlIndex = {
  /** Qualified type name → line of its definition in this document. */
  defs: Map<string, number>
  /** Namespace → domain document that defines it (from `edmx:Reference`). */
  refs: Map<string, { domain: string; version: string }>
  /** Clickable type names: line, 1-based columns [start, end), name. */
  links: { line: number; start: number; end: number; fq: string }[]
}

const LINK_RE = /\b(?:Type|BaseType|EntityType|Function|Action)="(?:Collection\()?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)\)?"/g
const DEF_RE = /^\s*<(?:EntityType|ComplexType|EnumType|TypeDefinition|Action|Function|Term|EntityContainer)\s[^>]*?\bName="([^"]+)"/

/** Definitions, references and type links of a (pretty-printed) EDMX document. */
function indexXml(lines: string[]): XmlIndex {
  const out: XmlIndex = { defs: new Map(), refs: new Map(), links: [] }
  let ns = ""
  let ref: { domain: string; version: string } | null = null
  lines.forEach((line, i) => {
    const n = i + 1
    const schema = /<Schema\s[^>]*\bNamespace="([^"]+)"/.exec(line)
    if (schema) ns = schema[1]
    const r = /<edmx:Reference\s[^>]*Uri="[^"]*\/servlet\/odata\/(v\d+)\/([^/"]+)\/\$metadata"/i.exec(line)
    if (r) ref = { version: r[1].toLowerCase(), domain: decodeURIComponent(r[2]) }
    const inc = /<edmx:Include\s[^>]*Namespace="([^"]+)"/.exec(line)
    if (inc && ref) out.refs.set(inc[1], ref)
    const def = DEF_RE.exec(line)
    // overloads (Action/Function) share a name: keep the first
    if (def && ns && !out.defs.has(`${ns}.${def[1]}`)) out.defs.set(`${ns}.${def[1]}`, n)
    for (const m of line.matchAll(LINK_RE)) {
      if (m[1].startsWith("Edm.")) continue
      const start = (m.index ?? 0) + m[0].indexOf(m[1]) + 1
      out.links.push({ line: n, start, end: start + m[1].length, fq: m[1] })
    }
  })
  return out
}

/**
 * `$metadata` XML in a read-only editor where type names are links: a type of
 * this document jumps to its definition, another domain's type opens that
 * domain's `$metadata` (`onOpenType`). `focus` (`fq` or `fq#n`) scrolls to a definition.
 */
export function XmlMetadataView({
  xml,
  focus,
  focusDone,
  target: keptTarget,
  scrollKey,
  onViewed,
  onOpenType,
}: {
  xml: string
  focus?: string
  /** The `focus` already scrolled to; coming back to the tab keeps its scroll instead. */
  focusDone?: string
  /** Definition to highlight (kept across tab switches). */
  target?: string
  scrollKey?: string
  onViewed: (patch: { xmlFocusDone?: string; xmlTarget?: string }) => void
  onOpenType: (domain: string, version: string, fq: string) => void
}) {
  const index = useMemo(() => indexXml(xml.split("\n")), [xml])
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null)
  const monacoRef = useRef<Parameters<OnMount>[1] | null>(null)
  const target = useRef<string[]>([])
  const latest = useRef({ index, onOpenType, onViewed })
  useEffect(() => {
    latest.current = { index, onOpenType, onViewed }
  })

  /** Highlights `fq`'s definition; scrolls there unless `scroll` is false. */
  const reveal = (fq: string, scroll = true) => {
    const ed = editorRef.current
    const monaco = monacoRef.current
    const line = latest.current.index.defs.get(fq)
    if (!ed || !monaco || !line) return false
    if (scroll) {
      ed.revealLineNearTop(line, monaco.editor.ScrollType.Smooth)
      ed.setPosition({ lineNumber: line, column: 1 })
    }
    target.current = ed.deltaDecorations(target.current, [
      { range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: "wc-xml-target" } },
    ])
    return true
  }

  /** Scrolls to a focus that has not been shown yet, and remembers it was. */
  const showFocus = () => {
    if (!focus || focus === focusDone) return
    const fq = focus.split("#")[0]
    if (reveal(fq)) latest.current.onViewed({ xmlFocusDone: focus, xmlTarget: fq })
  }

  const open = (fq: string) => {
    if (reveal(fq)) return latest.current.onViewed({ xmlTarget: fq })
    const ns = fq.slice(0, fq.lastIndexOf("."))
    const other = latest.current.index.refs.get(ns)
    if (other) latest.current.onOpenType(other.domain, other.version, fq)
    else toast.info(`${fq} is not defined in this document or one it references.`)
  }

  const decorate = () => {
    const ed = editorRef.current
    const monaco = monacoRef.current
    if (!ed || !monaco) return
    const { links, defs, refs } = latest.current.index
    linkIds.current = ed.deltaDecorations(
      linkIds.current,
      links.map((l) => {
        const other = defs.has(l.fq) ? null : refs.get(l.fq.slice(0, l.fq.lastIndexOf(".")))
        return {
          range: new monaco.Range(l.line, l.start, l.line, l.end),
          options: {
            inlineClassName: "wc-xml-link",
            hoverMessage: { value: other ? `Click: open **${other.domain} ${other.version}** $metadata at \`${l.fq}\`` : `Click: go to \`${l.fq}\`` },
          },
        }
      }),
    )
  }
  const linkIds = useRef<string[]>([])

  // new XML: relink; new focus (or XML for it): scroll there
  useEffect(() => {
    decorate()
  }, [index])
  useEffect(() => {
    showFocus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, index])

  const onMount: OnMount = (ed, monaco) => {
    editorRef.current = ed
    monacoRef.current = monaco
    decorate()
    // back on the tab: keep where the user was, keep the highlight
    if (scrollKey) keepEditorScroll(ed, scrollKey)
    if (keptTarget) reveal(keptTarget, !(scrollKey && hasKeptScroll(scrollKey)) && focus === focusDone)
    showFocus()
    // a click (not a drag-select) on a type name follows it
    ed.onMouseUp((e) => {
      const pos = e.target.position
      if (!pos || !ed.getSelection()?.isEmpty()) return
      const hit = latest.current.index.links.find((l) => l.line === pos.lineNumber && pos.column >= l.start && pos.column < l.end)
      if (hit) open(hit.fq)
    })
  }

  return <CodeEditor value={xml} language="xml" readOnly onMount={onMount} />
}

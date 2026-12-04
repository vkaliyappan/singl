import { invoke } from "@tauri-apps/api/core"

// OData `$metadata` (EDMX) for the Windchill workbench: a parsed model of entity
// types, entity sets and operations, used by the Metadata tab and by query
// option completion ($select, $expand, $filter, $orderby).
//
// A domain's document references others (`PTC.WindchillEntity` lives in
// `v3/PTC/$metadata`), so loading a domain also loads every document it
// references, so inherited properties and navigation targets resolve.

export type EdmProperty = {
  name: string
  type: string
  nullable: boolean
  readOnly: boolean
  filterable: boolean
  sortable: boolean
  description: string
}

export type EdmNav = { name: string; type: string; collection: boolean; description: string }

export type EdmType = {
  fq: string
  name: string
  ns: string
  kind: "entity" | "complex"
  baseType: string
  abstract: boolean
  keys: string[]
  props: EdmProperty[]
  navs: EdmNav[]
  description: string
  operations: string
}

export type EdmParam = { name: string; type: string; nullable: boolean }

export type EdmOperation = {
  fq: string
  name: string
  kind: "action" | "function"
  bound: boolean
  /** Type of the binding (first) parameter, without `Collection(...)`. */
  bindingType: string
  bindingCollection: boolean
  params: EdmParam[]
  returnType: string
  description: string
}

export type EdmEnum = { fq: string; name: string; members: string[] }

export type EdmSet = { name: string; type: string; singleton: boolean }

type EdmDoc = {
  namespaces: string[]
  types: EdmType[]
  operations: EdmOperation[]
  enums: EdmEnum[]
  sets: EdmSet[]
  refs: { domain: string; version: string; namespaces: string[] }[]
}

export type EdmModel = {
  domain: string
  version: string
  /** Namespace of the domain's own schema, e.g. `PTC.ProdMgmt`. */
  namespace: string
  types: Map<string, EdmType>
  operations: EdmOperation[]
  enums: Map<string, EdmEnum>
  /** Entity sets and singletons of the domain's container, by name. */
  sets: Map<string, EdmSet>
  /** The raw XML of the domain's own document. */
  xml: string
  /** Referenced documents that could not be loaded. */
  missing: string[]
  /** Which domain document defines each namespace (`PTC` → v3/PTC). */
  nsDomain: Map<string, { domain: string; version: string }>
}

export const wcMetadataXml = (envId: string, domain: string, version: string, refresh = false) =>
  invoke<string>("wc_metadata", { envId, domain, version, refresh })

// ---- parsing ---------------------------------------------------------------------------

const els = (parent: Element | Document, tag: string) => Array.from(parent.getElementsByTagNameNS("*", tag))
const kids = (parent: Element, tag: string) => Array.from(parent.children).filter((c) => c.localName === tag)

function annotations(el: Element) {
  const out = new Map<string, string>()
  for (const a of kids(el, "Annotation")) {
    const term = a.getAttribute("Term") ?? ""
    const text = a.getAttribute("String") ?? kids(a, "String")[0]?.textContent ?? a.getAttribute("Bool") ?? "true"
    out.set(term.slice(term.lastIndexOf(".") + 1), text)
  }
  return out
}

const unwrap = (t: string) => {
  const m = /^Collection\((.*)\)$/.exec(t)
  return { type: m ? m[1] : t, collection: !!m }
}

/** `…/servlet/odata/v3/PTC/$metadata` → `{ domain: "PTC", version: "v3" }`. */
function refTarget(uri: string) {
  const m = /\/servlet\/odata\/(v\d+)\/([^/]+)\/\$metadata/i.exec(uri)
  return m ? { version: m[1], domain: decodeURIComponent(m[2]) } : null
}

export function parseEdmx(xml: string): EdmDoc {
  const doc = new DOMParser().parseFromString(xml, "application/xml")
  const err = doc.getElementsByTagName("parsererror")[0]
  if (err) throw new Error(`Metadata is not valid XML: ${err.textContent?.slice(0, 200)}`)

  const refs = els(doc, "Reference").flatMap((r) => {
    const t = refTarget(r.getAttribute("Uri") ?? "")
    return t ? [{ ...t, namespaces: els(r, "Include").map((i) => i.getAttribute("Namespace") ?? "") }] : []
  })

  const out: EdmDoc = { namespaces: [], types: [], operations: [], enums: [], sets: [], refs }
  for (const schema of els(doc, "Schema")) {
    const ns = schema.getAttribute("Namespace") ?? ""
    out.namespaces.push(ns)
    for (const el of [...kids(schema, "EntityType"), ...kids(schema, "ComplexType")]) {
      const name = el.getAttribute("Name") ?? ""
      const ann = annotations(el)
      out.types.push({
        fq: `${ns}.${name}`,
        name,
        ns,
        kind: el.localName === "EntityType" ? "entity" : "complex",
        baseType: el.getAttribute("BaseType") ?? "",
        abstract: el.getAttribute("Abstract") === "true",
        keys: kids(el, "Key").flatMap((k) => kids(k, "PropertyRef").map((p) => p.getAttribute("Name") ?? "")),
        description: ann.get("Description") ?? "",
        operations: ann.get("Operations") ?? "",
        props: kids(el, "Property").map((p) => {
          const a = annotations(p)
          return {
            name: p.getAttribute("Name") ?? "",
            type: p.getAttribute("Type") ?? "",
            nullable: p.getAttribute("Nullable") !== "false",
            readOnly: a.has("ReadOnly") || a.has("Computed"),
            filterable: !a.has("NonFilterable"),
            sortable: !a.has("NonSortable"),
            description: a.get("Description") ?? (a.has("UpdateableViaAction") ? a.get("UpdateableViaAction")! : ""),
          }
        }),
        navs: kids(el, "NavigationProperty").map((n) => ({
          name: n.getAttribute("Name") ?? "",
          ...unwrap(n.getAttribute("Type") ?? ""),
          description: annotations(n).get("Description") ?? "",
        })),
      })
    }
    for (const el of kids(schema, "EnumType")) {
      const name = el.getAttribute("Name") ?? ""
      out.enums.push({ fq: `${ns}.${name}`, name, members: kids(el, "Member").map((m) => m.getAttribute("Name") ?? "") })
    }
    for (const el of [...kids(schema, "Action"), ...kids(schema, "Function")]) {
      const name = el.getAttribute("Name") ?? ""
      const bound = el.getAttribute("IsBound") === "true"
      const params = kids(el, "Parameter").map((p) => ({
        name: p.getAttribute("Name") ?? "",
        type: p.getAttribute("Type") ?? "",
        nullable: p.getAttribute("Nullable") !== "false",
      }))
      const binding = bound && params[0] ? unwrap(params[0].type) : { type: "", collection: false }
      out.operations.push({
        fq: `${ns}.${name}`,
        name,
        kind: el.localName === "Action" ? "action" : "function",
        bound,
        bindingType: binding.type,
        bindingCollection: binding.collection,
        params: bound ? params.slice(1) : params,
        returnType: kids(el, "ReturnType")[0]?.getAttribute("Type") ?? "",
        description: annotations(el).get("Description") ?? "",
      })
    }
    for (const c of kids(schema, "EntityContainer")) {
      for (const s of kids(c, "EntitySet")) out.sets.push({ name: s.getAttribute("Name") ?? "", type: s.getAttribute("EntityType") ?? "", singleton: false })
      for (const s of kids(c, "Singleton")) out.sets.push({ name: s.getAttribute("Name") ?? "", type: s.getAttribute("Type") ?? "", singleton: true })
    }
  }
  return out
}

// ---- loading -------------------------------------------------------------------------------

const docs = new Map<string, Promise<{ xml: string; doc: EdmDoc }>>()
const models = new Map<string, Promise<EdmModel>>()

function loadDoc(envId: string, domain: string, version: string, refresh: boolean) {
  const key = `${envId}|${domain.toLowerCase()}|${version}`
  if (refresh || !docs.has(key)) {
    const p = wcMetadataXml(envId, domain, version, refresh).then((xml) => ({ xml, doc: parseEdmx(xml) }))
    p.catch(() => docs.delete(key))
    docs.set(key, p)
  }
  return docs.get(key)!
}

/** The domain's model with every referenced document merged in (memoised per environment). */
export function loadModel(envId: string, domain: string, version: string, refresh = false): Promise<EdmModel> {
  const key = `${envId}|${domain.toLowerCase()}|${version}`
  if (refresh) {
    for (const k of [...docs.keys()]) if (k.startsWith(`${envId}|`)) docs.delete(k)
    models.delete(key)
  }
  if (!models.has(key)) {
    const p = build(envId, domain, version, refresh)
    p.catch(() => models.delete(key))
    models.set(key, p)
  }
  return models.get(key)!
}

async function build(envId: string, domain: string, version: string, refresh: boolean): Promise<EdmModel> {
  const main = await loadDoc(envId, domain, version, refresh)
  const model: EdmModel = {
    domain,
    version,
    namespace: main.doc.namespaces[0] ?? "",
    types: new Map(),
    operations: [],
    enums: new Map(),
    sets: new Map(main.doc.sets.map((s) => [s.name, s])),
    xml: main.xml,
    missing: [],
    nsDomain: new Map(main.doc.namespaces.map((ns) => [ns, { domain, version }])),
  }
  const add = (d: EdmDoc) => {
    for (const r of d.refs)
      for (const ns of r.namespaces) if (!model.nsDomain.has(ns)) model.nsDomain.set(ns, { domain: r.domain, version: r.version })
    for (const t of d.types) model.types.set(t.fq, t)
    for (const e of d.enums) model.enums.set(e.fq, e)
    model.operations.push(...d.operations)
  }
  add(main.doc)

  // Breadth-first over references: direct ones, then any they reference that
  // the model still needs (base types or navigation targets in unknown namespaces).
  const seen = new Set([`${domain.toLowerCase()}|${version}`])
  let queue = main.doc.refs
  for (let depth = 0; queue.length && depth < 3; depth++) {
    const next: EdmDoc["refs"] = []
    const batch = queue.filter((r) => {
      const k = `${r.domain.toLowerCase()}|${r.version}`
      if (seen.has(k)) return false
      seen.add(k)
      return depth === 0 || needs(model, r.namespaces)
    })
    const loaded = await Promise.allSettled(batch.map((r) => loadDoc(envId, r.domain, r.version, refresh)))
    loaded.forEach((res, i) => {
      if (res.status === "fulfilled") {
        add(res.value.doc)
        next.push(...res.value.doc.refs)
      } else model.missing.push(`${batch[i].version}/${batch[i].domain}`)
    })
    queue = next
  }
  return model
}

function needs(model: EdmModel, namespaces: string[]) {
  for (const t of model.types.values()) {
    const wanted = [t.baseType, ...t.navs.map((n) => n.type)]
    if (wanted.some((w) => w && !model.types.has(w) && namespaces.some((ns) => w.startsWith(`${ns}.`)))) return true
  }
  return false
}

// ---- queries over the model -----------------------------------------------------------

/** The type and its base types, most derived first. */
export function lineage(model: EdmModel, fq: string): EdmType[] {
  const out: EdmType[] = []
  for (let t = model.types.get(fq); t && out.length < 20; t = model.types.get(t.baseType)) out.push(t)
  return out
}

/** Properties and navigation properties including inherited ones (own first). */
export function members(model: EdmModel, fq: string) {
  const props: (EdmProperty & { from: string })[] = []
  const navs: (EdmNav & { from: string })[] = []
  const seen = new Set<string>()
  for (const t of lineage(model, fq)) {
    for (const p of t.props) {
      if (seen.has(p.name)) continue
      seen.add(p.name)
      props.push({ ...p, from: t.fq })
    }
    for (const n of t.navs) {
      if (seen.has(n.name)) continue
      seen.add(n.name)
      navs.push({ ...n, from: t.fq })
    }
  }
  return { props, navs }
}

/** The other domain that defines `fq`, when it is not the model's own. */
export function foreignDomain(model: EdmModel, fq: string) {
  const t = model.types.get(fq)
  const ns = t?.ns ?? fq.slice(0, fq.lastIndexOf("."))
  if (model.nsDomain.get(ns)?.domain.toLowerCase() === model.domain.toLowerCase()) return null
  return model.nsDomain.get(ns) ?? null
}

/** The request URL of a domain's `$metadata` document. */
export const metadataUrl = (domain: string, version: string) => `{{odata}}/${version}/${domain}/$metadata`

export function derivedTypes(model: EdmModel, fq: string) {
  return [...model.types.values()].filter((t) => t.baseType === fq)
}

/** Bound operations that apply to the type (or its base types). */
export function boundOperations(model: EdmModel, fq: string, collection?: boolean) {
  const chain = new Set(lineage(model, fq).map((t) => t.fq))
  return model.operations.filter((o) => o.bound && chain.has(o.bindingType) && (collection == null || o.bindingCollection === collection))
}

export type UrlTarget = {
  domain: string
  version: string
  /** Remaining path after the domain, e.g. `Parts('{PartId}')/Uses`. */
  path: string
}

/** Finds the domain and version in a request URL (`{{odata}}/v5/ProdMgmt/...` or `/servlet/odata/v5/...`). */
export function urlTarget(url: string): UrlTarget | null {
  const m = /(?:\{\{\s*odata\s*\}\}|\/servlet\/odata)\/(v\d+)\/([^/?#(]+)(?:\/([^?#]*))?/i.exec(url)
  return m ? { version: m[1].toLowerCase(), domain: decodeURIComponent(m[2]), path: m[3] ?? "" } : null
}

/** Splits a resource path on `/` outside of parentheses and quotes. */
function segments(path: string) {
  const out: string[] = []
  let cur = ""
  let depth = 0
  let quote = false
  for (const ch of path) {
    if (ch === "'") quote = !quote
    else if (!quote && ch === "(") depth++
    else if (!quote && ch === ")") depth--
    if (ch === "/" && depth <= 0 && !quote) {
      out.push(cur)
      cur = ""
    } else cur += ch
  }
  if (cur) out.push(cur)
  return out.filter(Boolean)
}

/**
 * The entity type a resource path addresses, following entity sets, keys,
 * navigation properties, type casts and bound operation results.
 * `null` when the path ends on something without properties.
 */
export function resolvePath(model: EdmModel, path: string): { type: string; collection: boolean } | null {
  let cur: { type: string; collection: boolean } | null = null
  for (const raw of segments(path)) {
    const paren = raw.indexOf("(")
    const name = decodeURIComponent(paren >= 0 ? raw.slice(0, paren) : raw)
    const keyed = paren >= 0
    if (name.startsWith("$")) return cur // $count, $value, $ref
    if (!cur) {
      const set = model.sets.get(name)
      if (set) {
        cur = { type: set.type, collection: !set.singleton && !keyed }
        continue
      }
      const op = model.operations.find((o) => !o.bound && (o.name === name || o.fq === name))
      if (!op) return null
      cur = op.returnType ? unwrap(op.returnType) : null
      continue
    }
    if (keyed && !cur.collection) return null
    const t = cur.type
    const { props, navs } = members(model, t)
    const nav = navs.find((n) => n.name === name)
    if (nav) {
      cur = { type: nav.type, collection: nav.collection && !keyed }
      continue
    }
    if (model.types.has(name)) {
      cur = { type: name, collection: cur.collection }
      continue
    }
    const op = boundOperations(model, t).find((o) => o.name === name || o.fq === name)
    if (op) {
      cur = op.returnType ? unwrap(op.returnType) : null
      continue
    }
    const prop = props.find((p) => p.name === name)
    if (prop && model.types.has(unwrap(prop.type).type)) {
      cur = unwrap(prop.type)
      continue
    }
    return null
  }
  return cur && model.types.has(cur.type) ? cur : null
}

// ---- completion -------------------------------------------------------------------------

export type CompletionItem = { label: string; insert: string; detail?: string; kind: "prop" | "nav" | "option" | "keyword" | "func" | "value"; dim?: boolean }
export type Completion = { from: number; to: number; items: CompletionItem[] }

export const QUERY_OPTIONS: { key: string; detail: string }[] = [
  { key: "$select", detail: "Properties to return: Number,Name" },
  { key: "$expand", detail: "Related entities: Uses($select=Quantity;$expand=Uses)" },
  { key: "$filter", detail: "Number eq '0001' and startswith(Name,'A')" },
  { key: "$orderby", detail: "Name asc, LastModified desc" },
  { key: "$top", detail: "Return at most N entities" },
  { key: "$skip", detail: "Skip the first N entities" },
  { key: "$count", detail: "true: include @odata.count" },
  { key: "$search", detail: "Free-text search" },
  { key: "$levels", detail: "Expand depth (with $expand)" },
  { key: "ptc.search", detail: "Windchill keyword search" },
]

const EXPAND_OPTIONS = ["$select", "$expand", "$filter", "$orderby", "$top", "$skip", "$count", "$levels"]
const FILTER_WORDS = ["eq", "ne", "gt", "ge", "lt", "le", "and", "or", "not", "in", "null", "true", "false"]
const FILTER_FUNCS = ["contains", "startswith", "endswith", "tolower", "toupper", "trim", "length", "indexof", "substring", "year", "month", "day", "now"]

const short = (t: string) => t.replace(/^Edm\./, "").replace(/^Collection\((.*)\)$/, "$1[]")

function rank(items: CompletionItem[], prefix: string) {
  const p = prefix.toLowerCase()
  if (!p) return items
  const starts = items.filter((i) => i.label.toLowerCase().startsWith(p))
  const has = items.filter((i) => !i.label.toLowerCase().startsWith(p) && i.label.toLowerCase().includes(p))
  return [...starts, ...has]
}

/** Completion for a query option's value, at `cursor`. `option` is the parameter key (`$expand`, …). */
export function completeValue(model: EdmModel, rootType: string, option: string, text: string, cursor: number): Completion | null {
  option = option.trim().toLowerCase()
  if (!["$select", "$expand", "$filter", "$orderby"].includes(option)) return null

  // Walk the text before the cursor tracking nested $expand contexts.
  type Ctx = { type: string; option: string | null; parens: number }
  const stack: Ctx[] = [{ type: rootType, option, parens: 0 }]
  let ident = ""
  let quote = false
  for (let i = 0; i < cursor; i++) {
    const ch = text[i]
    const top = stack[stack.length - 1]
    if (quote) {
      if (ch === "'") quote = false
      continue
    }
    if (ch === "'") {
      quote = true
      ident = ""
    } else if (/[\w$.]/.test(ch)) ident += ch
    else {
      if (ch === "(") {
        if (top.option === "$expand" && ident && !ident.startsWith("$")) {
          const nav = members(model, top.type).navs.find((n) => n.name === ident)
          stack.push({ type: nav?.type ?? "", option: null, parens: 0 })
        } else top.parens++
      } else if (ch === ")") {
        if (top.parens > 0) top.parens--
        else if (stack.length > 1) stack.pop()
      } else if (ch === "=" && stack.length > 1 && ident.startsWith("$")) top.option = ident.toLowerCase()
      else if (ch === ";" && stack.length > 1) top.option = null
      ident = ""
    }
  }
  if (quote) return null
  const top = stack[stack.length - 1]
  let to = cursor
  while (to < text.length && /[\w$.]/.test(text[to])) to++
  const from = cursor - ident.length
  const done = (items: CompletionItem[]) => {
    const ranked = rank(items, ident)
    return ranked.length ? { from, to, items: ranked } : null
  }

  if (top.option === null) return done(EXPAND_OPTIONS.map((o) => ({ label: o, insert: `${o}=`, kind: "option" as const })))
  if (!top.type) return null
  const { props, navs } = members(model, top.type)
  const propItems = (filter: (p: EdmProperty) => boolean) =>
    props.map((p) => ({ label: p.name, insert: p.name, detail: short(p.type), kind: "prop" as const, dim: !filter(p) }))

  // The token in $orderby/$filter is preceded by a property? then offer keywords.
  const before = text.slice(0, from).trimEnd()
  const afterWord = /[\w')]$/.test(before) && before.length > 0
  switch (top.option) {
    case "$select":
      return done([{ label: "*", insert: "*", detail: "all properties", kind: "keyword" }, ...propItems(() => true)])
    case "$expand":
      return done([
        { label: "*", insert: "*", detail: "all navigation properties", kind: "keyword" },
        ...navs.map((n) => ({ label: n.name, insert: n.name, detail: short(n.collection ? `Collection(${n.type})` : n.type), kind: "nav" as const })),
      ])
    case "$orderby":
      if (afterWord && !/,$/.test(before))
        return done(["asc", "desc"].map((w) => ({ label: w, insert: w, kind: "keyword" as const })))
      return done(propItems((p) => p.sortable))
    case "$filter": {
      const words = FILTER_WORDS.map((w) => ({ label: w, insert: w, kind: "keyword" as const }))
      const funcs = FILTER_FUNCS.map((f) => ({ label: f, insert: `${f}(`, detail: "function", kind: "func" as const }))
      const enumProp = /(\w+)\s+(?:eq|ne)\s*$/.exec(before)
      const prop = enumProp && props.find((p) => p.name === enumProp[1])
      const en = prop && model.enums.get(prop.type)
      if (en) return done(en.members.map((m) => ({ label: m, insert: `'${m}'`, kind: "value" as const })))
      if (afterWord && !/\b(and|or|not)$/.test(before) && !/[(,]$/.test(before)) return done(words)
      return done([...propItems((p) => p.filterable), ...funcs, ...words.filter((w) => w.label === "not")])
    }
  }
  return null
}

/** Completion for a parameter key (`$se` → `$select`). */
export function completeKey(text: string): Completion | null {
  const items = rank(
    QUERY_OPTIONS.map((o) => ({ label: o.key, insert: o.key, detail: o.detail, kind: "option" as const })),
    text,
  )
  if (!items.length || (items.length === 1 && items[0].label === text)) return null
  return { from: 0, to: text.length, items }
}

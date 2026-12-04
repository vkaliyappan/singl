"use client"

import { useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import { toast } from "sonner"
import { IconAlertTriangle, IconCircleCheck, IconSparkles, IconX } from "@tabler/icons-react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { errorMessage } from "@/lib/settings"
import type { KeyValue, RequestSpec } from "@/lib/windchill"
import { boundOperations, members, type EdmModel } from "@/lib/wc-metadata"

const SYSTEM = `You turn a plain-language request into a Windchill REST (OData v4) request.
Reply with JSON only, no prose and no code fences:
{"url": "<full URL, keep the {{odata}} prefix>", "query": [{"key": "$filter", "value": "..."}], "note": "<one short sentence>"}
Rules:
- Use only properties, navigation properties and functions listed in the metadata. Respect "not filterable" / "not sortable".
- "query" holds OData system options ($select, $filter, $orderby, $top, $expand, $count, ...) and other query parameters; omit options you do not need.
- Keep the URL's domain and version unless the request clearly needs another entity set of the same domain.
- Use literal values the user gives. For a value the user does not give, use a {{variable}} placeholder, e.g. {{partNumber}}.
- String literals use single quotes in $filter.`

/** The parts of the metadata a model needs to write the query, kept short. */
function context(spec: RequestSpec, model: EdmModel | null, type: string) {
  const lines = [`Method: ${spec.method}`, `Current URL: ${spec.url}`]
  const rows = spec.query.filter((q) => q.enabled && q.key && q.value)
  if (rows.length) lines.push(`Current params: ${rows.map((q) => `${q.key}=${q.value}`).join(" & ")}`)
  if (!model) return lines.join("\n")
  lines.push(`Domain: ${model.domain} ${model.version}`)
  lines.push(`Entity sets: ${[...model.sets.values()].map((s) => `${s.name} (${s.type.slice(s.type.lastIndexOf(".") + 1)})`).join(", ")}`)
  if (type) {
    const { props, navs } = members(model, type)
    lines.push(`\nEntity type of the URL: ${type}`)
    lines.push(
      "Properties:\n" +
        props
          .map((p) => {
            const flags = [!p.filterable && "not filterable", !p.sortable && "not sortable"].filter(Boolean).join(", ")
            return `- ${p.name}: ${p.type}${flags ? ` (${flags})` : ""}${p.description ? ` — ${p.description.slice(0, 80)}` : ""}`
          })
          .join("\n"),
    )
    if (navs.length) lines.push("Navigation properties:\n" + navs.map((n) => `- ${n.name}: ${n.collection ? `Collection(${n.type})` : n.type}`).join("\n"))
    const ops = boundOperations(model, type)
    if (ops.length)
      lines.push(
        "Bound functions/actions:\n" +
          ops
            .map((o) => `- ${o.kind} ${o.fq}(${o.params.slice(1).map((p) => `${p.name}: ${p.type}`).join(", ")})${o.bindingCollection ? " on collection" : ""}`)
            .join("\n"),
      )
  }
  return lines.join("\n")
}

function parseReply(text: string): { url?: string; query?: { key: string; value: string }[]; note?: string } {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start < 0 || end < start) throw new Error("The model did not return JSON.")
  return JSON.parse(text.slice(start, end + 1))
}

export function AiQueryBox({
  spec,
  model,
  type,
  onApply,
}: {
  spec: RequestSpec
  model: EdmModel | null
  type: string
  onApply: (patch: Partial<RequestSpec>) => void
}) {
  const [ask, setAsk] = useState("")
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState("")
  const [error, setError] = useState("")

  const run = async () => {
    const request = ask.trim()
    if (!request || busy) return
    setBusy(true)
    setNote("")
    setError("")
    try {
      const prompt = `${context(spec, model, type)}\n\nRequest: ${request}`
      const reply = parseReply(await invoke<string>("assistant_quick", { system: SYSTEM, prompt }))
      const query: KeyValue[] = [
        // path parameters stay; query rows are replaced
        ...spec.query.filter((q) => q.in === "path"),
        ...(reply.query ?? []).filter((q) => q?.key).map((q) => ({ key: q.key, value: String(q.value ?? ""), enabled: true, in: "query" })),
      ]
      onApply({ query, ...(reply.url ? { url: reply.url } : {}) })
      const filled = query.length - spec.query.filter((q) => q.in === "path").length
      const urlChanged = !!reply.url && reply.url !== spec.url
      const summary = `Filled ${filled} param${filled === 1 ? "" : "s"}${urlChanged ? " and updated the URL" : ""}.`
      setNote(reply.note ? `${summary} ${reply.note}` : summary)
      toast.success(`Ask AI: ${summary}`)
    } catch (e) {
      const message = errorMessage(e)
      setError(message || "Something went wrong.")
      toast.error(`Ask AI: ${message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mb-2">
      <form
        className="flex items-center gap-2 rounded-md border bg-input/20 py-0 pr-0 pl-2 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30 dark:bg-input/30"
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <IconSparkles className="size-4 shrink-0 text-primary" />
        <input
          value={ask}
          onChange={(e) => setAsk(e.target.value)}
          onKeyDown={(e) => {
            // handled here: implicit form submission is not reliable in every WebView
            if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              e.stopPropagation()
              void run()
            }
          }}
          readOnly={busy}
          placeholder="Ask AI to fill the query, e.g. latest version of a part by number"
          className="h-8 min-w-0 flex-1 bg-transparent text-xs outline-none"
        />
        <Button type="submit" size="sm" disabled={!ask.trim() || busy} title="Fill the query (Enter)" className="shrink-0">
          {busy ? <Spinner className="size-4" /> : <IconSparkles className="size-4" />}
          {busy ? "Thinking…" : "Fill"}
        </Button>
      </form>
      {busy && <p className="mt-2 text-xs text-muted-foreground">Asking the default model in Settings → AI…</p>}
      {error && (
        <div className="mt-2 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-2 text-xs text-destructive">
          <IconAlertTriangle className="mt-px size-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" title="Dismiss" onClick={() => setError("")} className="shrink-0 opacity-70 hover:opacity-100">
            <IconX className="size-4" />
          </button>
        </div>
      )}
      {note && !error && !busy && (
        <div className="mt-2 flex items-start gap-2 rounded-md border border-success/30 bg-success/5 px-2 py-2 text-xs text-success">
          <IconCircleCheck className="mt-px size-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{note}</span>
          <button type="button" title="Dismiss" onClick={() => setNote("")} className="shrink-0 opacity-70 hover:opacity-100">
            <IconX className="size-4" />
          </button>
        </div>
      )}
    </div>
  )
}

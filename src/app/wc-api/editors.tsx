"use client"

import { useCallback, useState } from "react"
import dynamic from "next/dynamic"
import type { OnMount } from "@monaco-editor/react"
import { IconPlus, IconTrash } from "@tabler/icons-react"
import { useTheme } from "@/components/providers"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import type { Extract, KeyValue } from "@/lib/windchill"
import type { Completion } from "@/lib/wc-metadata"
import { cn } from "@/lib/utils"
import { AutocompleteInput } from "./metadata"

const MonacoEditor = dynamic(() => import("@monaco-editor/react"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center gap-2 font-mono text-xs text-muted-foreground">
      <Spinner className="size-4" />
      Loading editor…
    </div>
  ),
})

export function CodeEditor({
  value,
  onChange,
  language = "json",
  readOnly = false,
  onMount,
}: {
  value: string
  onChange?: (v: string) => void
  language?: string
  readOnly?: boolean
  onMount?: OnMount
}) {
  const { resolvedTheme } = useTheme()
  return (
    <MonacoEditor
      height="100%"
      language={language}
      value={value}
      onChange={(v) => onChange?.(v ?? "")}
      onMount={onMount}
      theme={resolvedTheme === "dark" ? "vs-dark" : "light"}
      options={{
        readOnly,
        minimap: { enabled: false },
        fontSize: 12,
        lineNumbersMinChars: 3,
        scrollBeyondLastLine: false,
        wordWrap: "on",
        automaticLayout: true,
        tabSize: 2,
        folding: true,
        renderLineHighlight: readOnly ? "none" : "line",
      }}
    />
  )
}

const cell =
  "h-8 w-full min-w-0 bg-transparent px-2 font-mono text-xs outline-none placeholder:text-muted-foreground/60 focus:bg-muted/40"

/** Editable key/value rows; an empty last row is always offered for adding. */
export function KeyValueTable({
  rows,
  onChange,
  keyLabel = "Key",
  valueLabel = "Value",
  showIn = false,
  placeholderKey = "name",
  placeholderValue = "value or {{variable}}",
  suggestKey,
  suggestValue,
}: {
  rows: KeyValue[]
  onChange: (rows: KeyValue[]) => void
  keyLabel?: string
  valueLabel?: string
  showIn?: boolean
  placeholderKey?: string
  placeholderValue?: string
  /** Suggestions for a key cell (e.g. OData query options). */
  suggestKey?: (row: KeyValue, text: string, cursor: number) => Completion | null
  /** Suggestions for a value cell, given its row (e.g. properties for `$select`). */
  suggestValue?: (row: KeyValue, text: string, cursor: number) => Completion | null
}) {
  const update = (i: number, patch: Partial<KeyValue>) => {
    const next = rows.slice()
    if (i === rows.length) next.push({ key: "", value: "", enabled: true, ...patch })
    else next[i] = { ...next[i], ...patch }
    onChange(next)
  }
  const remove = (i: number) => onChange(rows.filter((_, j) => j !== i))
  const all = [...rows, { key: "", value: "", enabled: true } as KeyValue]

  return (
    <div className="overflow-hidden rounded-md border">
      <table className="w-full table-fixed border-collapse text-xs">
        <thead className="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            <th className="w-8" />
            <th className="w-[32%] px-2 py-2 text-left font-medium">{keyLabel}</th>
            {showIn && <th className="w-16 px-2 py-2 text-left font-medium">In</th>}
            <th className="px-2 py-2 text-left font-medium">{valueLabel}</th>
            <th className="w-8" />
          </tr>
        </thead>
        <tbody>
          {all.map((r, i) => {
            const ghost = i === rows.length
            return (
              <tr key={i} className={cn("border-t", !r.enabled && !ghost && "opacity-50")} title={r.description || undefined}>
                <td className="text-center">
                  {!ghost && <Checkbox checked={r.enabled} onCheckedChange={(on) => update(i, { enabled: !!on })} aria-label="Enabled" />}
                </td>
                <td className="border-l">
                  <AutocompleteInput
                    className={cell}
                    value={r.key}
                    placeholder={ghost ? placeholderKey : ""}
                    onChange={(key) => update(i, { key })}
                    suggest={suggestKey && ((text, cursor) => suggestKey(r, text, cursor))}
                  />
                </td>
                {showIn && (
                  <td className="border-l">
                    <select
                      className="h-8 w-full bg-transparent px-2 text-xs outline-none"
                      value={r.in === "path" ? "path" : "query"}
                      onChange={(e) => update(i, { in: e.target.value })}
                    >
                      <option value="query">query</option>
                      <option value="path">path</option>
                    </select>
                  </td>
                )}
                <td className="border-l">
                  <AutocompleteInput
                    className={cell}
                    value={r.value}
                    placeholder={ghost ? placeholderValue : r.description || ""}
                    onChange={(value) => update(i, { value })}
                    suggest={suggestValue && ((text, cursor) => suggestValue(r, text, cursor))}
                  />
                </td>
                <td className="text-center">
                  {!ghost && (
                    <Button variant="ghost" size="icon-xs" onClick={() => remove(i)} aria-label="Remove row">
                      <IconTrash />
                    </Button>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Extract rows: variable ← JSON path / header:Name / status. */
export function ExtractTable({ rows, onChange }: { rows: Extract[]; onChange: (rows: Extract[]) => void }) {
  const kv: KeyValue[] = rows.map((r) => ({ key: r.var, value: r.path, enabled: r.enabled }))
  return (
    <div className="space-y-2">
      <KeyValueTable
        rows={kv}
        onChange={(next) => onChange(next.map((r) => ({ var: r.key, path: r.value, enabled: r.enabled })))}
        keyLabel="Variable"
        valueLabel="From response"
        placeholderKey="partId"
        placeholderValue="value[0].ID · header:ETag · status"
      />
      <p className="text-xs text-muted-foreground">
        After a successful call each variable is saved on the active environment, so later requests (and collection runs) can use{" "}
        <code className="rounded bg-muted px-2">{"{{partId}}"}</code>.
      </p>
    </div>
  )
}

type PromptState = { title: string; label: string; value: string; resolve: (v: string | null) => void }

/** A text prompt as a dialog (`window.prompt` is not reliable in the desktop webview). */
export function usePrompt(): [React.ReactNode, (title: string, label: string, initial?: string) => Promise<string | null>] {
  const [state, setState] = useState<PromptState | null>(null)
  const ask = useCallback(
    (title: string, label: string, initial = "") => new Promise<string | null>((resolve) => setState({ title, label, value: initial, resolve })),
    [],
  )
  const close = (v: string | null) => {
    state?.resolve(v)
    setState(null)
  }
  const node = (
    <Dialog open={!!state} onOpenChange={(o) => !o && close(null)}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">{state?.title}</DialogTitle>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
            if (state?.value.trim()) close(state.value.trim())
          }}
        >
          <div className="space-y-2">
            <Label className="text-xs">{state?.label}</Label>
            <Input autoFocus value={state?.value ?? ""} onChange={(e) => state && setState({ ...state, value: e.target.value })} />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => close(null)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!state?.value.trim()}>
              <IconPlus />
              OK
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
  return [node, ask]
}

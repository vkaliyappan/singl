"use client"

// Build Editions: pick which modules (nav pages) go into a separately installed
// copy of singl, then build and publish it. Editions live in editions/<id>.json
// in the singl checkout; `pnpm release --edition <id>` does the build.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { IconPackages, IconPlugConnected, IconPlus, IconRefresh, IconTrash } from "@tabler/icons-react"
import { PageHeader } from "@/components/page-header"
import { PathInput } from "@/components/path-input"
import { navSections } from "@/components/nav-config"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { isTauri } from "@/lib/clock-widget"
import { askConfirm } from "@/lib/confirm"
import { ALWAYS_ON } from "@/lib/modules"
import { errorMessage } from "@/lib/settings"
import { cn } from "@/lib/utils"
import {
  attachBuild,
  buildStore,
  cancelJob,
  deleteEdition,
  detectRoot,
  listEditions,
  saveEdition,
  startBuild,
  type Bump,
  type Edition,
  type EditionsInfo,
} from "@/lib/editions"

const ROOT_KEY = "singl.editions.root"

/** The pages this code base has: the nav items. A new page in nav-config shows up here by itself. */
const NAV_MODULES = navSections.flatMap((s) => s.items.map((i) => i.href))

/** Every module: pages plus the MCP server binaries found in the checkout (`mcp:<name>`). */
function allModules(info: EditionsInfo | null) {
  return [...NAV_MODULES, ...(info?.mcpServers.map((m) => m.id) ?? [])]
}

/** "full" is the whole app from tauri.conf.json; anything else is an edition id. */
type Selection = { kind: "full" } | { kind: "edition"; id: string } | { kind: "new" }

function blankEdition(all: string[]): Edition {
  return {
    id: "",
    name: "",
    version: "1.0.0",
    productName: "",
    identifier: "",
    updateDir: "",
    modules: [...ALWAYS_ON],
    seen: [...all],
  }
}

function newModules(e: Edition, all: string[]) {
  return all.filter((m) => !e.seen.includes(m))
}

function readRoot() {
  try {
    return localStorage.getItem(ROOT_KEY) ?? ""
  } catch {
    return ""
  }
}

function writeRoot(root: string) {
  try {
    localStorage.setItem(ROOT_KEY, root)
  } catch {}
}

export default function EditionsPage() {
  const [root, setRoot] = useState("")
  const [info, setInfo] = useState<EditionsInfo | null>(null)
  const [error, setError] = useState("")
  const [selection, setSelection] = useState<Selection>({ kind: "full" })
  const [draft, setDraft] = useState<Edition | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)

  const [bump, setBump] = useState<Bump>("")
  const [notes, setNotes] = useState("")
  const [debug, setDebug] = useState(false)
  const [publish, setPublish] = useState(true)
  // Lives outside the page so a build keeps its log when you leave and come back.
  const { jobId, log, finished, label: buildLabel } = useSyncExternalStore(buildStore.subscribe, buildStore.get, buildStore.get)
  const logRef = useRef<HTMLPreElement>(null)

  const load = useCallback(async (dir: string) => {
    if (!dir.trim()) {
      setInfo(null)
      return
    }
    try {
      const next = await listEditions(dir)
      setInfo(next)
      setError("")
      writeRoot(next.root)
      return next
    } catch (err) {
      setInfo(null)
      setError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    if (!isTauri()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setError("Builds run in the desktop app. Open Singl through Tauri to use this page.")
      return
    }
    const saved = readRoot()
    ;(saved ? Promise.resolve(saved) : detectRoot().then((d) => d ?? "")).then((dir) => {
      setRoot(dir)
      if (dir) void load(dir)
      else setError("Choose the singl source folder (the checkout with src-tauri/ and package.json) to build from.")
    })
  }, [load])

  useEffect(() => {
    if (isTauri()) void attachBuild()
  }, [])

  // A build ended (maybe while this page was closed): show the new versions.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (finished > 0 && root) void load(root)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished])

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
  }, [log])

  function select(next: Selection) {
    setSelection(next)
    setDirty(false)
    if (next.kind === "full") setDraft(null)
    else if (next.kind === "new") setDraft(blankEdition(allModules(info)))
    else setDraft(info?.editions.find((e) => e.id === next.id) ?? null)
  }

  async function trySelect(next: Selection) {
    if (dirty && !(await askConfirm("Discard unsaved changes to this edition?", "Unsaved changes"))) return
    select(next)
  }

  function edit(patch: Partial<Edition>) {
    setDraft((d) => {
      if (!d) return d
      const next = { ...d, ...patch }
      // A new edition's product name and identifier follow its id until typed over.
      if (selection.kind === "new" && patch.id !== undefined) {
        if (!d.productName || d.productName === `singl-${d.id}`) next.productName = patch.id ? `singl-${patch.id}` : ""
        if (!d.identifier || d.identifier === `com.singl.${d.id}`) next.identifier = patch.id ? `com.singl.${patch.id}` : ""
      }
      return next
    })
    setDirty(true)
  }

  function toggleModule(href: string, on: boolean) {
    if (!draft || ALWAYS_ON.includes(href)) return
    edit({ modules: on ? [...draft.modules, href] : draft.modules.filter((m) => m !== href) })
  }

  async function save(): Promise<Edition | null> {
    if (!draft) return null
    setSaving(true)
    try {
      const previousId = selection.kind === "edition" ? selection.id : null
      // Saving acknowledges every module that exists now, so "New" badges clear.
      const saved = await saveEdition(root, { ...draft, seen: allModules(info) }, previousId)
      await load(root)
      setSelection({ kind: "edition", id: saved.id })
      setDraft(saved)
      setDirty(false)
      toast.success(`Saved ${saved.name}`)
      return saved
    } catch (err) {
      toast.error("Could not save the edition", { description: errorMessage(err) })
      return null
    } finally {
      setSaving(false)
    }
  }

  async function remove() {
    if (selection.kind !== "edition" || !draft) return
    if (!(await askConfirm(`Delete the edition "${draft.name}"? Its file editions/${selection.id}.json is removed; published installers stay.`, "Delete edition"))) return
    try {
      await deleteEdition(root, selection.id)
      await load(root)
      select({ kind: "full" })
    } catch (err) {
      toast.error("Could not delete the edition", { description: errorMessage(err) })
    }
  }

  async function build() {
    let editionId: string | null = null
    if (selection.kind !== "full") {
      // Build what is on screen: save first.
      const saved = dirty || selection.kind === "new" ? await save() : draft
      if (!saved) return
      editionId = saved.id
    }
    const label = editionId ? (info?.editions.find((e) => e.id === editionId)?.name ?? editionId) : "Full app"
    try {
      await startBuild({ root, edition: editionId, bump, notes, debug, publish }, label)
      toast.success(`${label} ${publish ? "built and published" : "built"}`)
      setBump("")
      const next = await load(root)
      if (editionId) setDraft(next?.editions.find((e) => e.id === editionId) ?? null)
    } catch (err) {
      const msg = errorMessage(err)
      toast.error(`${label} build failed`, { description: msg })
      // A bump may have been written before the build failed.
      const next = await load(root)
      if (editionId) setDraft(next?.editions.find((e) => e.id === editionId) ?? null)
    }
  }

  const running = jobId !== null
  const current = selection.kind === "full" ? null : draft
  const all = useMemo(() => allModules(info), [info])
  const fresh = useMemo(() => (current ? newModules(current, all) : []), [current, all])

  return (
    <div className="flex flex-col gap-6 p-8">
      <PageHeader
        title="Build Editions"
        description="Choose the modules a separate copy of singl ships with, then build and publish it. Pages you add to the sidebar show up here as modules by themselves."
      />

      <div className="flex max-w-3xl flex-col gap-2">
        <Label htmlFor="editions-root">singl source folder</Label>
        <div className="flex gap-2">
          <div className="flex-1">
            <PathInput
              id="editions-root"
              directory
              dialogTitle="Choose the singl checkout"
              value={root}
              disabled={running}
              onChange={(e) => setRoot(e.target.value)}
              onBlur={() => void load(root)}
              onPick={(p) => {
                setRoot(p)
                void load(p)
              }}
            />
          </div>
          <Button variant="outline" size="lg" disabled={running || !root} onClick={() => void load(root)} title="Reload editions">
            <IconRefresh className="size-4" />
          </Button>
        </div>
      </div>

      {error && <p className="max-w-3xl rounded-xl border bg-card px-4 py-4 text-xs text-muted-foreground">{error}</p>}
      {info?.problems.map((p) => (
        <p key={p} className="max-w-3xl rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2 text-xs text-destructive">
          {p}
        </p>
      ))}

      {info && (
        <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
          {/* Edition list */}
          <div className="flex flex-col gap-2">
            <EditionRow
              active={selection.kind === "full"}
              title="Full app"
              subtitle={`${info.base.productName} · v${info.base.version} · all modules`}
              onClick={() => void trySelect({ kind: "full" })}
              disabled={running}
            />
            {info.editions.map((e) => (
              <EditionRow
                key={e.id}
                active={selection.kind === "edition" && selection.id === e.id}
                title={e.name}
                subtitle={`${e.productName} · v${e.version} · ${e.modules.length} modules`}
                badge={newModules(e, all).length > 0 ? `${newModules(e, all).length} new` : undefined}
                onClick={() => void trySelect({ kind: "edition", id: e.id })}
                disabled={running}
              />
            ))}
            {selection.kind === "new" && <EditionRow active title={draft?.name || "New edition"} subtitle="Not saved yet" onClick={() => {}} />}
            <Button variant="outline" className="mt-2 justify-start" disabled={running || selection.kind === "new"} onClick={() => void trySelect({ kind: "new" })}>
              <IconPlus /> New edition
            </Button>
          </div>

          <div className="flex min-w-0 flex-col gap-6">
            {/* Edition details */}
            {selection.kind === "full" ? (
              <section className="rounded-xl border bg-card p-6">
                <h2 className="text-sm font-semibold">Full app</h2>
                <p className="mt-2 text-xs text-muted-foreground">
                  Every module, as installed today. Name, identifier and version come from src-tauri/tauri.conf.json (
                  {info.base.identifier}). A version bump here also updates package.json.
                </p>
              </section>
            ) : (
              current && (
                <section className="flex flex-col gap-6 rounded-xl border bg-card p-6">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Name" hint="Shown next to the logo in the title bar.">
                      <Input value={current.name} disabled={running} placeholder="Windchill" onChange={(e) => edit({ name: e.target.value })} />
                    </Field>
                    <Field label="Id" hint="File name: editions/<id>.json. Lowercase, digits, dashes.">
                      <Input value={current.id} disabled={running} placeholder="wc" className="font-mono" onChange={(e) => edit({ id: e.target.value.toLowerCase() })} />
                    </Field>
                    <Field label="Product name" hint="Installer and install folder name. Must differ from the full app.">
                      <Input value={current.productName} disabled={running} placeholder="singl-wc" onChange={(e) => edit({ productName: e.target.value })} />
                    </Field>
                    <Field label="Identifier" hint="Its own id lets it install beside the full app, with its own data.">
                      <Input value={current.identifier} disabled={running} placeholder="com.singl.wc" className="font-mono" onChange={(e) => edit({ identifier: e.target.value })} />
                    </Field>
                    <Field label="Version" hint="This edition's own version; Build can bump it.">
                      <Input value={current.version} disabled={running} className="font-mono" onChange={(e) => edit({ version: e.target.value })} />
                    </Field>
                    <Field label="Update folder" hint={`Where installers and latest.json go. Blank: releases/${current.id || "<id>"}.`}>
                      <PathInput
                        directory
                        dialogTitle="Choose the update folder"
                        value={current.updateDir}
                        disabled={running}
                        onChange={(e) => edit({ updateDir: e.target.value })}
                        onPick={(p) => edit({ updateDir: p })}
                      />
                    </Field>
                  </div>

                  <div className="flex flex-col gap-4">
                    <div className="flex items-center gap-2">
                      <h2 className="text-sm font-semibold">Modules</h2>
                      <span className="text-xs text-muted-foreground">
                        {current.modules.filter((m) => all.includes(m)).length} of {all.length}
                      </span>
                      {fresh.length > 0 && (
                        <span className="text-xs text-primary">{fresh.length} added since this edition was saved; review and save.</span>
                      )}
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                      {navSections.map((section) => {
                        const hrefs = section.items.map((i) => i.href)
                        const optional = hrefs.filter((h) => !ALWAYS_ON.includes(h))
                        const allOn = optional.length > 0 && optional.every((h) => current.modules.includes(h))
                        return (
                          <div key={section.title} className="rounded-lg border p-4">
                            <div className="mb-2 flex items-center justify-between">
                              <span className="text-xs font-semibold tracking-[0.08em] text-muted-foreground uppercase">{section.title}</span>
                              {optional.length > 0 && (
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  disabled={running}
                                  onClick={() =>
                                    edit({
                                      modules: allOn
                                        ? current.modules.filter((m) => !optional.includes(m))
                                        : [...current.modules, ...optional.filter((h) => !current.modules.includes(h))],
                                    })
                                  }
                                >
                                  {allOn ? "None" : "All"}
                                </Button>
                              )}
                            </div>
                            <div className="flex flex-col gap-2">
                              {section.items.map((item) => {
                                const locked = ALWAYS_ON.includes(item.href)
                                const Icon = item.icon
                                return (
                                  <label key={item.href} className={cn("flex items-center gap-2 text-xs", locked ? "opacity-70" : "cursor-pointer")}>
                                    <Checkbox
                                      checked={locked || current.modules.includes(item.href)}
                                      disabled={locked || running}
                                      onCheckedChange={(on) => toggleModule(item.href, Boolean(on))}
                                    />
                                    <Icon className="size-4 text-muted-foreground" />
                                    <span>{item.title}</span>
                                    {locked && <span className="text-xs text-muted-foreground">always</span>}
                                    {fresh.includes(item.href) && <Badge>New</Badge>}
                                  </label>
                                )
                              })}
                            </div>
                          </div>
                        )
                      })}
                      {info.mcpServers.length > 0 && (
                        <div className="rounded-lg border p-4">
                          <div className="mb-2 flex items-center justify-between">
                            <span className="text-xs font-semibold tracking-[0.08em] text-muted-foreground uppercase">MCP servers</span>
                          </div>
                          <div className="flex flex-col gap-2">
                            {info.mcpServers.map((m) => (
                              <label key={m.id} className="flex cursor-pointer items-start gap-2 text-xs" title={m.description}>
                                <Checkbox
                                  className="mt-0"
                                  checked={current.modules.includes(m.id)}
                                  disabled={running}
                                  onCheckedChange={(on) => toggleModule(m.id, Boolean(on))}
                                />
                                <IconPlugConnected className="mt-0 size-4 shrink-0 text-muted-foreground" />
                                <span className="flex min-w-0 flex-col gap-0">
                                  <span className="flex items-center gap-2">
                                    <span className="font-mono">{m.name}</span>
                                    {fresh.includes(m.id) && <Badge>New</Badge>}
                                  </span>
                                  <span className="line-clamp-2 text-xs text-muted-foreground">{m.description}</span>
                                </span>
                              </label>
                            ))}
                            <p className="text-xs text-muted-foreground">
                              Shipped next to the edition&apos;s exe as <span className="font-mono">&lt;name&gt;.exe</span>, reading the
                              edition&apos;s own data. Point Claude Code or another MCP client at it.
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Button onClick={() => void save()} disabled={running || saving || (!dirty && selection.kind !== "new")}>
                      {saving ? "Saving…" : "Save edition"}
                    </Button>
                    {selection.kind === "edition" && (
                      <Button variant="destructive" onClick={() => void remove()} disabled={running}>
                        <IconTrash /> Delete
                      </Button>
                    )}
                    {dirty && <span className="text-xs text-muted-foreground">Unsaved changes. Build saves them first.</span>}
                  </div>
                </section>
              )
            )}

            {/* Build & release */}
            <section className="flex flex-col gap-4 rounded-xl border bg-card p-6">
              <h2 className="text-sm font-semibold">Build &amp; release</h2>
              <div className="flex flex-wrap items-end gap-6">
                <Field label="Version">
                  <NativeSelect value={bump} disabled={running} onChange={(e) => setBump(e.target.value as Bump)}>
                    <NativeSelectOption value="">Keep {current ? current.version : info.base.version}</NativeSelectOption>
                    <NativeSelectOption value="bugfix">Bugfix +0.0.1</NativeSelectOption>
                    <NativeSelectOption value="minor">Minor +0.1.0</NativeSelectOption>
                    <NativeSelectOption value="major">Major +1.0.0</NativeSelectOption>
                  </NativeSelect>
                </Field>
                <label className="flex items-center gap-2 text-xs">
                  <Switch checked={publish} disabled={running} onCheckedChange={setPublish} />
                  Publish to the update folder
                </label>
                <label className="flex items-center gap-2 text-xs" title="Reuses target/debug. Close a running `tauri dev` app first.">
                  <Switch checked={debug} disabled={running} onCheckedChange={setDebug} />
                  Debug build
                </label>
              </div>
              <Field label="Release notes" hint="Shown in Settings → Updates of installed copies.">
                <Textarea value={notes} disabled={running} rows={2} onChange={(e) => setNotes(e.target.value)} placeholder="What changed" />
              </Field>
              <div className="flex items-center gap-2">
                <Button size="lg" disabled={running || saving || (selection.kind !== "full" && !current)} onClick={() => void build()}>
                  <IconPackages /> {running ? `Building ${buildLabel}…` : `Build ${current ? current.name || "edition" : "full app"}`}
                </Button>
                {running && (
                  <Button variant="outline" size="lg" onClick={() => jobId && void cancelJob(jobId)}>
                    Cancel
                  </Button>
                )}
                <span className="text-xs text-muted-foreground">
                  Runs <code className="font-mono">pnpm release{current ? ` --edition ${current.id || "<id>"}` : ""}</code> in the source folder. A
                  full rebuild takes several minutes.
                </span>
              </div>
              {log.length > 0 && (
                <pre
                  ref={logRef}
                  className="max-h-96 overflow-auto rounded-lg border bg-muted/40 p-4 font-mono text-xs leading-6 whitespace-pre-wrap"
                >
                  {log.join("\n")}
                </pre>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

function EditionRow({
  active,
  title,
  subtitle,
  badge,
  onClick,
  disabled,
}: {
  active: boolean
  title: string
  subtitle: string
  badge?: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex flex-col items-start gap-0 rounded-lg border px-4 py-2 text-left transition-colors disabled:opacity-60",
        active ? "border-primary/40 bg-primary/8" : "bg-card hover:bg-muted/60"
      )}
    >
      <span className="flex w-full items-center gap-2 text-sm font-medium">
        <span className="truncate">{title}</span>
        {badge && <Badge className="ml-auto">{badge}</Badge>}
      </span>
      <span className="truncate text-xs text-muted-foreground">{subtitle}</span>
    </button>
  )
}

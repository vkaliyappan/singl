"use client"

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { IconLock, IconPlus, IconTrash, IconWorld } from "@tabler/icons-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { askConfirm } from "@/lib/confirm"
import { errorMessage } from "@/lib/settings"
import { wcEnvDelete, wcEnvSave, wcEnvsList, type WcEnvironment } from "@/lib/windchill"
import { cn } from "@/lib/utils"
import { KeyValueTable } from "./editors"

type Draft = Pick<WcEnvironment, "id" | "name" | "baseUrl" | "apiVersion" | "protected" | "enabled" | "variables" | "position">

const blank = (): Draft => ({ id: "", name: "", baseUrl: "https://", apiVersion: "", protected: false, enabled: true, variables: [], position: 0 })

function hostOf(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** Accepts a pasted doc.html or OData URL and keeps only `https://host/Windchill`. */
function cleanBase(url: string) {
  const u = url.trim()
  const i = u.toLowerCase().indexOf("/windchill")
  return i > 0 ? u.slice(0, i + "/windchill".length) : u.replace(/\/+$/, "")
}

/** List + editor of Windchill environments. Used on Settings and in the API page's dialog. */
export function WcEnvironmentsEditor({ onChanged }: { onChanged?: (envs: WcEnvironment[]) => void }) {
  const [envs, setEnvs] = useState<WcEnvironment[] | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const list = await wcEnvsList()
    setEnvs(list)
    onChanged?.(list)
    return list
  }, [onChanged])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the backend
    load().catch((e) => toast.error(errorMessage(e)))
  }, [load])

  const save = async () => {
    if (!draft) return
    setSaving(true)
    try {
      const saved = await wcEnvSave({ ...draft, baseUrl: cleanBase(draft.baseUrl) })
      toast.success(`Saved ${saved.name}`)
      await load()
      setDraft(saved)
    } catch (e) {
      toast.error(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (env: WcEnvironment) => {
    if (!(await askConfirm(`Delete Windchill environment "${env.name}"? Its saved login and catalog cache go too.`, "Delete environment"))) return
    try {
      await wcEnvDelete(env.id)
      if (draft?.id === env.id) setDraft(null)
      await load()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }

  return (
    <div className="grid min-h-[320px] grid-cols-[200px_1fr] gap-4">
      <div className="flex flex-col gap-2 border-r pr-4">
        <Button variant="outline" size="sm" className="mb-2 justify-start" onClick={() => setDraft(blank())}>
          <IconPlus />
          New environment
        </Button>
        {envs?.length === 0 && <p className="px-2 text-xs text-muted-foreground">No environments yet.</p>}
        {envs?.map((e) => (
          <button
            key={e.id}
            type="button"
            onClick={() => setDraft({ ...e, variables: e.variables.map((v) => ({ ...v })) })}
            className={cn(
              "flex flex-col items-start rounded-md px-2 py-2 text-left text-xs hover:bg-muted",
              draft?.id === e.id && "bg-muted",
              !e.enabled && "opacity-50",
            )}
          >
            <span className="flex items-center gap-2 font-medium">
              {e.protected && <IconLock className="size-4 text-destructive" />}
              {e.name}
            </span>
            <span className="truncate text-xs text-muted-foreground">{hostOf(e.baseUrl)}</span>
          </button>
        ))}
      </div>

      {draft ? (
        <div className="flex min-w-0 flex-col gap-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label className="text-xs">Name</Label>
              <Input value={draft.name} placeholder="test, qa, prod…" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </div>
            <div className="space-y-2">
              <Label className="text-xs">Default API version</Label>
              <Input value={draft.apiVersion} placeholder="empty = each domain's latest" onChange={(e) => setDraft({ ...draft, apiVersion: e.target.value })} />
            </div>
          </div>
          <div className="space-y-2">
            <Label className="text-xs">Windchill base URL</Label>
            <Input
              value={draft.baseUrl}
              placeholder="https://host/Windchill"
              onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
              onBlur={() => setDraft({ ...draft, baseUrl: cleanBase(draft.baseUrl) })}
            />
            <p className="text-xs text-muted-foreground">Pasting the WRS doc page URL works; it is cut back to …/Windchill.</p>
          </div>
          <div className="flex flex-wrap gap-6">
            <label className="flex items-center gap-2 text-xs">
              <Switch checked={draft.protected} onCheckedChange={(on) => setDraft({ ...draft, protected: !!on })} />
              Protected (asks before every write; MCP needs confirm)
            </label>
            <label className="flex items-center gap-2 text-xs">
              <Switch checked={draft.enabled} onCheckedChange={(on) => setDraft({ ...draft, enabled: !!on })} />
              Enabled
            </label>
          </div>
          <div className="space-y-2">
            <Label className="text-xs">Variables</Label>
            <KeyValueTable rows={draft.variables} onChange={(variables) => setDraft({ ...draft, variables })} placeholderKey="partNumber" placeholderValue="value" />
            <p className="text-xs text-muted-foreground">
              Built in: <code>{"{{baseUrl}}"}</code> <code>{"{{odata}}"}</code> <code>{"{{version}}"}</code> <code>{"{{$guid}}"}</code>{" "}
              <code>{"{{$timestamp}}"}</code>. Extracts add their values here.
            </p>
          </div>
          <div className="mt-auto flex justify-between">
            {draft.id ? (
              <Button variant="destructive" size="sm" onClick={() => remove(draft as WcEnvironment)}>
                <IconTrash />
                Delete
              </Button>
            ) : (
              <span />
            )}
            <Button size="sm" onClick={save} disabled={saving || !draft.name.trim()}>
              {saving ? "Saving…" : "Save environment"}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
          <IconWorld className="size-6" />
          Pick an environment, or add one with its Windchill URL.
        </div>
      )}
    </div>
  )
}

export function WcEnvironmentsDialog({
  open,
  onOpenChange,
  onChanged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onChanged?: (envs: WcEnvironment[]) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">Windchill environments</DialogTitle>
          <DialogDescription className="text-xs">
            Each environment has its own URL, SSO login, service catalog and variables.
          </DialogDescription>
        </DialogHeader>
        <WcEnvironmentsEditor onChanged={onChanged} />
      </DialogContent>
    </Dialog>
  )
}

/** The Settings page section. */
export function WcEnvironmentsCard() {
  const [count, setCount] = useState<number | null>(null)
  const onChanged = useCallback((envs: WcEnvironment[]) => setCount(envs.length), [])
  return (
    <Card className="gap-0 border-border/60 py-0 shadow-xs">
      <CardHeader className="border-b border-border/40 px-4 py-2">
        <div className="flex items-center gap-2">
          <CardTitle className="text-xs font-semibold">Windchill Environments</CardTitle>
          {count != null && <Badge variant="outline">{count}</Badge>}
        </div>
        <CardDescription className="text-xs text-muted-foreground">
          Servers for the Windchill API page and the <code>windchill</code> MCP server. Separate from the ThingWorx environments.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-4">
        <WcEnvironmentsEditor onChanged={onChanged} />
      </CardContent>
    </Card>
  )
}

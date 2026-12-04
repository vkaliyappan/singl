"use client"

import { useEffect, useState } from "react"
import { isTauri } from "@/lib/clock-widget"
import { Workbench } from "./workbench"

export default function WcApiPage() {
  const [ok, setOk] = useState<boolean | null>(null)

  useEffect(() => {
    // isTauri() reads window, so it is only checked after mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOk(isTauri())
  }, [])

  if (ok === false) {
    return (
      <div className="p-8">
        <p className="rounded-xl border bg-card px-4 py-4 text-xs text-muted-foreground">
          The Windchill API workbench runs in the desktop app. Open Singl through Tauri to use it.
        </p>
      </div>
    )
  }
  if (!ok) return null
  return <Workbench />
}

"use client"

import { useEffect } from "react"
import { invoke, isTauri } from "@tauri-apps/api/core"
import { toast } from "sonner"

/**
 * Web and mail links anywhere in the app (chat answers, docs, tool output)
 * open in the default browser. The desktop webview opens no windows of its
 * own, so a plain `<a href target=_blank>` would otherwise do nothing.
 */
export function ExternalLinks() {
  useEffect(() => {
    if (!isTauri()) return
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || (e.button !== 0 && e.button !== 1)) return
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null
      if (!a) return
      const href = a.href
      const external = /^mailto:/i.test(href) || (/^https?:/i.test(href) && new URL(href).origin !== location.origin)
      if (!external) return
      e.preventDefault()
      invoke("open_external", { url: href }).catch((err) => toast.error(String(err?.message ?? err)))
    }
    document.addEventListener("click", onClick)
    document.addEventListener("auxclick", onClick)
    return () => {
      document.removeEventListener("click", onClick)
      document.removeEventListener("auxclick", onClick)
    }
  }, [])
  return null
}

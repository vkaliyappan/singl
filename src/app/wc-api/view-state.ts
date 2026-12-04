import { useCallback } from "react"
import type { OnMount } from "@monaco-editor/react"

// Workbench tabs remount their panes when you switch tabs, so scroll positions
// are kept here, by `<tab key>:<section>`, for the life of the page.

const scrolls = new Map<string, number>()

/** Keeps a scrolling element's position across remounts: spread on the element. */
export function useKeptScroll(key: string) {
  const ref = useCallback(
    (el: HTMLElement | null) => {
      const top = scrolls.get(key)
      if (el && top) requestAnimationFrame(() => (el.scrollTop = top))
    },
    [key],
  )
  return { ref, onScroll: (e: React.UIEvent<HTMLElement>) => void scrolls.set(key, e.currentTarget.scrollTop) }
}

/** Restores and tracks a Monaco editor's scroll position under `key`. */
export function keepEditorScroll(ed: Parameters<OnMount>[0], key: string) {
  const top = scrolls.get(key)
  if (top) ed.setScrollTop(top)
  ed.onDidScrollChange((e) => e.scrollTopChanged && scrolls.set(key, e.scrollTop))
}

/** Whether a scroll position was kept for `key` (so a mount should not jump elsewhere). */
export const hasKeptScroll = (key: string) => scrolls.has(key)

/** Drops everything kept for a closed tab. */
export function forgetTabScroll(tabKey: string) {
  for (const k of scrolls.keys()) if (k.startsWith(`${tabKey}:`)) scrolls.delete(k)
}

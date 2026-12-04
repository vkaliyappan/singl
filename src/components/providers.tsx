"use client"

import { createContext, useCallback, useContext, useEffect, useSyncExternalStore } from "react"
import { Toaster } from "@/components/ui/sonner"
import { UpdateNotifier } from "@/components/update-notifier"
import { ExternalLinks } from "@/components/external-links"

type Theme = "dark" | "light" | "system"
type ResolvedTheme = "dark" | "light"

interface ThemeContextValue {
  theme: Theme
  resolvedTheme: ResolvedTheme | undefined
  systemTheme: ResolvedTheme | undefined
  setTheme: (theme: Theme) => void
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined)

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext) ?? { theme: "system", resolvedTheme: undefined, systemTheme: undefined, setTheme: () => {} }
}

// Runs before first paint (inlined in <head>) so a static export never flashes the wrong theme.
export const themeInitScript = `try{var t=localStorage.getItem("theme")||"system";var d=t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.classList.toggle("dark",d);document.documentElement.style.colorScheme=d?"dark":"light"}catch(e){}`

function applyTheme(theme: Theme, system: ResolvedTheme | undefined) {
  const resolved: ResolvedTheme = theme === "system" ? (system ?? "light") : theme as ResolvedTheme
  document.documentElement.classList.toggle("dark", resolved === "dark")
  document.documentElement.style.colorScheme = resolved
}

function withTransitionsDisabled(fn: () => void) {
  const style = document.createElement("style")
  style.textContent = "*, *::before, *::after { transition: none !important; }"
  document.head.appendChild(style)
  fn()
  window.getComputedStyle(document.body)
  setTimeout(() => document.head.removeChild(style), 1)
}

// ── localStorage theme store ──────────────────────────────────────────────────

const themeListeners = new Set<() => void>()

function subscribeToTheme(callback: () => void) {
  themeListeners.add(callback)
  return () => { themeListeners.delete(callback) }
}

function getThemeSnapshot(): Theme {
  try {
    return (localStorage.getItem("theme") as Theme) || "system"
  } catch {
    return "system"
  }
}

// ── System theme (matchMedia) store ──────────────────────────────────────────

function subscribeToSystemTheme(callback: () => void) {
  const mq = window.matchMedia("(prefers-color-scheme: dark)")
  mq.addEventListener("change", callback)
  return () => mq.removeEventListener("change", callback)
}

function getSystemThemeSnapshot(): ResolvedTheme | undefined {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

// ── Provider ─────────────────────────────────────────────────────────────────

export function Providers({ children }: { children: React.ReactNode }) {
  const theme = useSyncExternalStore(subscribeToTheme, getThemeSnapshot, () => "system" as Theme)
  const systemTheme = useSyncExternalStore<ResolvedTheme | undefined>(
    subscribeToSystemTheme,
    getSystemThemeSnapshot,
    () => undefined,
  )

  useEffect(() => {
    applyTheme(theme, systemTheme)
  }, [theme, systemTheme])

  const setTheme = useCallback((newTheme: Theme) => {
    try { localStorage.setItem("theme", newTheme) } catch {}
    themeListeners.forEach(cb => cb())
    const sys = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
    withTransitionsDisabled(() => applyTheme(newTheme, sys))
  }, [])

  const resolvedTheme: ResolvedTheme | undefined = theme === "system" ? systemTheme : theme as ResolvedTheme

  return (
    <ThemeContext.Provider value={{ theme, resolvedTheme, systemTheme, setTheme }}>
      {children}
      <Toaster position="bottom-right" richColors closeButton />
      <UpdateNotifier />
      <ExternalLinks />
    </ThemeContext.Provider>
  )
}

// What the Windchill workbench hands the assistant when something is dragged
// onto it (see `setDragPins`): services, saved/open requests, history entries
// and responses, as pins with enough in them to act on.

import type { NewPin } from "@/lib/assistant/pins"
import type { HistoryEntry, KeyValue, RequestSpec, RunResult, ServiceSummary } from "@/lib/windchill"

const SCREEN = "wc-api"
/** Most of a response body a pin carries. */
const MAX_BODY = 60_000

const clip = (s: string) => (s.length > MAX_BODY ? `${s.slice(0, MAX_BODY)}\n… (${s.length - MAX_BODY} more characters cut)` : s)
const rows = (list: KeyValue[]) => list.filter((r) => r.enabled !== false && r.key).map((r) => ({ key: r.key, value: r.value, in: r.in }))

export function servicePin(domain: string, version: string, s: ServiceSummary, env?: string): NewPin {
  return {
    kind: "wc-service",
    label: `${s.method} ${s.path}`,
    screen: SCREEN,
    detail: `${domain} ${version}`,
    content: JSON.stringify({ environment: env, domain, version, method: s.method, path: s.path, summary: s.summary, operationId: s.operationId, kind: s.kind }),
  }
}

export function requestPin(name: string, spec: RequestSpec, env?: string): NewPin {
  return {
    kind: "wc-request",
    label: name || `${spec.method} ${spec.url}`,
    screen: SCREEN,
    detail: spec.method,
    content: JSON.stringify({
      environment: env,
      name,
      method: spec.method,
      url: spec.url,
      params: rows(spec.query),
      headers: rows(spec.headers),
      body: spec.body || undefined,
    }),
  }
}

export function resultPin(title: string, r: RunResult): NewPin {
  return {
    kind: "wc-response",
    label: `Response: ${title}`,
    screen: SCREEN,
    detail: r.error && !r.status ? "error" : `${r.status} · ${r.durationMs} ms`,
    content: JSON.stringify({
      environment: r.envName,
      method: r.method,
      url: r.url,
      status: r.status,
      statusText: r.statusText,
      error: r.error || undefined,
      headers: r.headers,
      body: clip(r.body),
    }),
  }
}

export function historyPin(h: HistoryEntry): NewPin {
  return {
    kind: "wc-response",
    label: `${h.method} ${h.requestName || h.url}`,
    screen: SCREEN,
    detail: h.error ? "error" : `${h.status} · ${h.durationMs} ms`,
    content: JSON.stringify({
      environment: h.envName,
      method: h.method,
      url: h.url,
      requestBody: h.requestBody || undefined,
      status: h.status,
      error: h.error || undefined,
      body: clip(h.responseBody),
    }),
  }
}

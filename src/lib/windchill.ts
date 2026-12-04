import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"

// Typed wrappers over src-tauri/src/commands/wc.rs (singl-core `wc`).
// Errors reject with `{ code, message }`; read them with errorMessage from @/lib/settings.

export type KeyValue = {
  key: string
  value: string
  enabled: boolean
  /** Request parameters: "query" (default) or "path" (fills `{key}` in the URL). */
  in?: string
  description?: string
}

export type Extract = { var: string; path: string; enabled: boolean }

export type WcEnvironment = {
  id: string
  name: string
  baseUrl: string
  apiVersion: string
  protected: boolean
  enabled: boolean
  variables: KeyValue[]
  position: number
  createdAt: number
  updatedAt: number
}

export type WcSessionStatus = {
  envId: string
  exists: boolean
  savedAt: number | null
  verifiedAt: number | null
  valid: boolean | null
  loginOpen: boolean
  message: string
}

export type Domain = { id: string; name: string; description: string; latestVersion: number; path: string }

export type ServiceSummary = {
  method: string
  path: string
  summary: string
  operationId: string
  kind: "entity" | "navigation" | "action" | "function" | "unclassified"
  group: string
  deprecated: boolean
}

export type DomainServices = {
  domain: string
  version: string
  title: string
  description: string
  serverUrl: string
  services: ServiceSummary[]
  /** Set when served from the on-disk cache: seconds since it was read from Windchill. */
  cacheAgeSecs: number | null
}

export type ServiceParam = {
  name: string
  in: string
  required: boolean
  type: string
  description: string
  default: unknown
}

export type ServiceDetail = {
  domain: string
  version: string
  method: string
  path: string
  summary: string
  description: string
  operationId: string
  urlTemplate: string
  parameters: ServiceParam[]
  requiresCsrf: boolean
  bodyRequired: boolean
  bodySchema: unknown
  bodyExample: string | null
  responseSchema: unknown
}

export type WcRequest = {
  id: string
  collectionId: string
  name: string
  method: string
  url: string
  query: KeyValue[]
  headers: KeyValue[]
  body: string
  extracts: Extract[]
  notes: string
  position: number
  createdAt?: number
  updatedAt?: number
}

export type WcCollection = {
  id: string
  name: string
  description: string
  variables: KeyValue[]
  position: number
  requests: WcRequest[]
  createdAt?: number
  updatedAt?: number
}

export type RequestSpec = {
  method: string
  url: string
  query: KeyValue[]
  headers: KeyValue[]
  body: string
  extracts: Extract[]
  requestId?: string
  requestName?: string
  collectionId?: string
}

export type RunResult = {
  historyId: number
  envId: string
  envName: string
  requestName: string
  method: string
  url: string
  requestHeaders: KeyValue[]
  requestBody: string
  status: number
  statusText: string
  headers: KeyValue[]
  body: string
  durationMs: number
  finalUrl: string
  sessionExpired: boolean
  csrfAdded: boolean
  extracted: KeyValue[]
  extractErrors: string[]
  error: string
}

export type CollectionRun = {
  collection: string
  envName: string
  results: RunResult[]
  passed: number
  failed: number
  skipped: string[]
}

export type HistoryEntry = {
  id: number
  envId: string
  envName: string
  requestId: string
  requestName: string
  source: string
  method: string
  url: string
  requestHeaders: string
  requestBody: string
  status: number
  responseHeaders: string
  responseBody: string
  durationMs: number
  error: string
  /** Unix seconds. */
  createdAt: number
}

export const METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD"] as const

export const isWrite = (method: string) => !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())

export const runOk = (r: RunResult) => !r.error && !r.sessionExpired && r.status > 0 && r.status < 400

// environments
export const wcEnvsList = () => invoke<WcEnvironment[]>("wc_envs_list")
export const wcEnvSave = (env: Partial<WcEnvironment> & { name: string; baseUrl: string }) =>
  invoke<WcEnvironment>("wc_env_save", {
    env: { id: "", apiVersion: "", protected: false, enabled: true, variables: [], position: 0, ...env },
  })
export const wcEnvDelete = (id: string) => invoke<void>("wc_env_delete", { id })

// session
export const wcSessionStatus = (envId: string) => invoke<WcSessionStatus>("wc_session_status", { envId })
export const wcLoginStart = (envId: string) => invoke<WcSessionStatus>("wc_session_login_start", { envId })
export const wcLoginPoll = (envId: string) => invoke<WcSessionStatus>("wc_session_login_poll", { envId })
export const wcLoginRestart = (envId: string) => invoke<WcSessionStatus>("wc_session_login_restart", { envId })
export const wcLoginFinish = (envId: string) => invoke<WcSessionStatus>("wc_session_login_finish", { envId })
export const wcLoginCancel = (envId: string) => invoke<WcSessionStatus>("wc_session_login_cancel", { envId })
export const wcSessionCheck = (envId: string) => invoke<WcSessionStatus>("wc_session_check", { envId })
export const wcSessionClear = (envId: string) => invoke<WcSessionStatus>("wc_session_clear", { envId })

// catalog
export const wcDomains = (envId: string) => invoke<Domain[]>("wc_domains", { envId })
export const wcServices = (envId: string, domain: string, version: string, refresh = false) =>
  invoke<DomainServices>("wc_services", { envId, domain, version, refresh })
export const wcServiceDetail = (envId: string, domain: string, version: string, method: string, path: string) =>
  invoke<ServiceDetail>("wc_service_detail", { envId, domain, version, method, path })
export const wcCacheClear = (envId: string, domain?: string) => invoke<void>("wc_cache_clear", { envId, domain })

// sending
export const wcSend = (envId: string, spec: RequestSpec, jobId?: string) => invoke<RunResult>("wc_send", { envId, spec, jobId })
export const wcCancel = (jobId: string) => invoke<boolean>("job_cancel", { id: jobId })
export const wcCollectionRun = (
  envId: string,
  collectionId: string,
  opts: { only?: string[]; stopOnError?: boolean; jobId?: string } = {},
) => invoke<CollectionRun>("wc_collection_run", { envId, collectionId, ...opts })
export const onRunStep = (cb: (r: RunResult) => void): Promise<UnlistenFn> =>
  listen<RunResult>("wc://run-step", (e) => cb(e.payload))

// collections
export const wcCollections = () => invoke<WcCollection[]>("wc_collections_list")
export const wcCollectionSave = (c: Partial<WcCollection> & { name: string }) =>
  invoke<string>("wc_collection_save", {
    collection: { id: "", description: "", variables: [], position: 0, requests: [], ...c },
  })
export const wcCollectionDelete = (id: string) => invoke<void>("wc_collection_delete", { id })
export const wcCollectionExport = (id: string) => invoke<string>("wc_collection_export", { id })
export const wcCollectionImport = (json: string) => invoke<string>("wc_collection_import", { json })
export const wcRequestSave = (request: WcRequest) => invoke<WcRequest>("wc_request_save", { request })
export const wcRequestDelete = (id: string) => invoke<void>("wc_request_delete", { id })
export const wcRequestsReorder = (collectionId: string, ids: string[]) =>
  invoke<void>("wc_requests_reorder", { collectionId, ids })

// history
export const wcHistory = (opts: { limit?: number; env?: string; search?: string } = {}) =>
  invoke<HistoryEntry[]>("wc_history_list", opts)
export const wcHistoryGet = (id: number) => invoke<HistoryEntry>("wc_history_get", { id })
export const wcHistoryClear = () => invoke<void>("wc_history_clear")

/** A request built from a catalog service: URL template, path/query params, example body. */
export function specFromService(d: ServiceDetail): RequestSpec {
  const query: KeyValue[] = d.parameters
    .filter((p) => p.in === "path" || p.in === "query")
    .map((p) => ({
      key: p.name,
      value: p.default != null && p.in === "query" && p.name !== "$count" ? String(p.default) : "",
      // Path params are needed; OData query options start off.
      enabled: p.in === "path" || p.required,
      in: p.in,
      description: p.description,
    }))
  const headers: KeyValue[] = d.parameters
    .filter((p) => p.in === "header")
    .map((p) => ({ key: p.name, value: "", enabled: p.required, description: p.description }))
  return {
    method: d.method,
    url: d.urlTemplate,
    query,
    headers,
    body: d.bodyExample ?? "",
    extracts: [],
  }
}

export const emptySpec = (): RequestSpec => ({ method: "GET", url: "{{odata}}/", query: [], headers: [], body: "", extracts: [] })

export const methodColor = (m: string) =>
  ({
    GET: "text-emerald-600 dark:text-emerald-400",
    POST: "text-amber-600 dark:text-amber-400",
    PATCH: "text-violet-600 dark:text-violet-400",
    PUT: "text-sky-600 dark:text-sky-400",
    DELETE: "text-red-600 dark:text-red-400",
  })[m.toUpperCase()] ?? "text-muted-foreground"

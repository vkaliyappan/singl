// What the assistant changed, so open screens can show it. A tool call that
// succeeds becomes one window event; each screen reloads what it shows.

export type ChangeScope = "entities" | "flows" | "repo" | "presets";

export type AssistantChange = {
  scope: ChangeScope;
  tool: string;
  input: Record<string, unknown>;
};

const EVENT = "singl:assistant-changed";

// An agent CLI's own tools (Claude Code with Settings → AI local tools on,
// Codex, Antigravity) write files directly, past the app's tools. Any of them
// may have touched the exported entities or the repo checkout.
const NATIVE_FILE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "PowerShell"];

// The tools that change local data (Risk::Write / Destructive in
// singl-core/src/assistant/tools), by the screens that show it.
const SCOPES: Record<ChangeScope, string[]> = {
  entities: [
    "entity_write",
    "entity_edit",
    "entity_create",
    "entity_rename",
    "entity_delete",
    "entity_undo",
    "entity_export",
    "entity_reexport",
    "deploy_export_entities",
    "deploy_extract_services",
    ...NATIVE_FILE_TOOLS,
  ],
  flows: [
    "flow_create",
    "flow_rename",
    "flow_delete",
    "flow_duplicate",
    "flow_save",
    "flow_move",
    "flow_folder_create",
    "flow_folder_rename",
    "flow_folder_move",
    "flow_folder_delete",
  ],
  repo: [
    "repo_clone",
    "repo_checkout",
    "repo_fetch",
    "repo_pull",
    "repo_clean",
    "repo_write_file",
    "repo_edit_file",
    "repo_undo",
    "repo_commit",
    ...NATIVE_FILE_TOOLS,
  ],
  presets: ["service_preset_save", "service_preset_delete"],
};

/** Which screens a tool's success touches; empty for read-only or unrelated tools. */
export function scopesOf(tool: string): ChangeScope[] {
  return (Object.entries(SCOPES) as [ChangeScope, string[]][])
    .filter(([, tools]) => tools.includes(tool))
    .map(([scope]) => scope);
}

function dispatch(detail: AssistantChange) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail }));
}

export function emitAssistantChange(tool: string, input: unknown) {
  if (typeof window === "undefined") return;
  const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  for (const scope of scopesOf(tool)) dispatch({ scope, tool, input: args });
}

/**
 * A turn ended: its CLI may have edited files with its own tools, which send
 * no tool events. Screens showing files reload what has no unsaved edits.
 */
export function emitTurnEnded() {
  if (typeof window === "undefined") return;
  for (const scope of ["entities", "repo"] as const) dispatch({ scope, tool: "turn_end", input: {} });
}

/** Calls `listener` after the assistant changes something in `scope`. Returns an unsubscribe. */
export function onAssistantChange(scope: ChangeScope, listener: (change: AssistantChange) => void) {
  const handle = (e: Event) => {
    const change = (e as CustomEvent<AssistantChange>).detail;
    if (change?.scope === scope) listener(change);
  };
  window.addEventListener(EVENT, handle);
  return () => window.removeEventListener(EVENT, handle);
}

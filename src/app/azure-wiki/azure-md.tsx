"use client"

// Tiptap extensions for Azure DevOps wiki markdown. Anything the editor has no
// rich-text form for (TOC, ::: mermaid / video / query-table blocks, $$ math,
// HTML blocks, YAML front matter, inline HTML, @<user> mentions, $math$) is
// kept as an atom holding its exact source, so a page round-trips without
// losing or rewriting it. Images keep Azure's ` =WxH` size suffix.

import { useEffect, useMemo, useRef, useState } from "react"
import { mergeAttributes, Node } from "@tiptap/react"
import Image from "@tiptap/extension-image"
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react"
import katex from "katex"
import "katex/dist/katex.min.css"
import { MermaidBlock } from "@/components/assistant/rich/mermaid-block"
import { attachmentUrl } from "@/lib/wiki"
import { cn } from "@/lib/utils"

// ---- block atoms ------------------------------------------------------------------

const TOC = /^[ \t]*\[\[_(?:TOC|TOSP)_\]\][ \t]*(?:\n|$)/
const CONTAINER_LINE = /^:::[ \t]*query-table\b[^\n]*?:::[ \t]*(?:\n|$)/
const CONTAINER = /^:::[ \t]*[A-Za-z][\w-]*[^\n]*\n[\s\S]*?\n:::[ \t]*(?:\n|$)/
const MATH = /^\$\$[\s\S]+?\$\$[ \t]*(?:\n|$)/
const HTML_TAGS =
  "details|summary|div|table|thead|tbody|tfoot|tr|td|th|p|center|section|article|aside|header|footer|nav|ul|ol|li|dl|dt|dd|pre|h[1-6]|blockquote|hr|video|audio|iframe|figure|figcaption|style|script|form|object|embed|picture|source"
const HTML = new RegExp(`^ {0,3}(?:<!--[\\s\\S]*?-->|</?(?:${HTML_TAGS})(?=[\\s>/])[^\\n]*(?:\\n(?![ \\t]*\\n)[^\\n]*)*)[ \\t]*(?:\\n|$)`, "i")
const FRONT_MATTER = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/

/** First line start where a TOC or `:::` block begins (they may cut a paragraph short). */
function blockStart(src: string) {
  const m = /(^|\n)(?=[ \t]*\[\[_(?:TOC|TOSP)_\]\]|:::)/.exec(src)
  return m ? m.index + m[1].length : -1
}

export type RawKind = "toc" | "mermaid" | "video" | "query" | "container" | "math" | "html" | "frontmatter"

export function rawKind(raw: string): RawKind {
  const t = raw.trimStart()
  if (t.startsWith("[[_")) return "toc"
  if (t.startsWith(":::")) {
    const kind = /^:::\s*([\w-]+)/.exec(t)?.[1]?.toLowerCase()
    if (kind === "mermaid") return "mermaid"
    if (kind === "video") return "video"
    if (kind === "query-table") return "query"
    return "container"
  }
  if (t.startsWith("$$")) return "math"
  if (t.startsWith("---")) return "frontmatter"
  return "html"
}

const KIND_LABEL: Record<RawKind, string> = {
  toc: "Table of contents",
  mermaid: "Mermaid diagram",
  video: "Video",
  query: "Query table",
  container: "Block",
  math: "Math",
  html: "HTML",
  frontmatter: "YAML front matter",
}

function RawBlockView({ node, updateAttributes, editor, selected }: ReactNodeViewProps) {
  const raw = String(node.attrs.raw ?? "")
  const kind = rawKind(raw)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(raw)
  const area = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editing) area.current?.focus()
  }, [editing])

  const finish = () => {
    setEditing(false)
    const next = draft.replace(/\s+$/, "")
    if (next !== raw) updateAttributes({ raw: next })
  }

  let body: React.ReactNode
  if (editing) {
    body = (
      <textarea
        ref={area}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={finish}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault()
            finish()
          }
        }}
        rows={Math.min(24, Math.max(3, draft.split("\n").length + 1))}
        className="w-full resize-y rounded border bg-background p-2 font-mono text-xs outline-none focus:border-ring"
        spellCheck={false}
      />
    )
  } else if (kind === "toc") {
    body = <div className="text-xs text-muted-foreground">{raw.includes("TOSP") ? "Sub-pages list ([[_TOSP_]])" : "Table of contents ([[_TOC_]])"}</div>
  } else if (kind === "mermaid") {
    const src = raw.replace(/^:::\s*mermaid[^\n]*\n/i, "").replace(/\n:::\s*$/, "")
    body = <MermaidBlock source={src} />
  } else if (kind === "math") {
    body = <MathView source={raw.replace(/^\$\$/, "").replace(/\$\$\s*$/, "")} display />
  } else {
    body = <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs text-muted-foreground">{raw}</pre>
  }

  return (
    <NodeViewWrapper
      className={cn("azure-raw my-2 rounded-md border border-dashed bg-muted/30 p-2", selected && "ring-2 ring-ring")}
      data-drag-handle
    >
      <div className="mb-1 flex items-center gap-2" contentEditable={false}>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          {KIND_LABEL[kind]}
        </span>
        {editor.isEditable && !editing && (
          <button
            type="button"
            className="text-[11px] text-muted-foreground hover:text-foreground hover:underline"
            onClick={() => {
              setDraft(raw)
              setEditing(true)
            }}
          >
            Edit source
          </button>
        )}
      </div>
      <div contentEditable={false}>{body}</div>
    </NodeViewWrapper>
  )
}

function MathView({ source, display }: { source: string; display?: boolean }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(source.trim(), { displayMode: !!display, throwOnError: false })
    } catch {
      return null
    }
  }, [source, display])
  if (html == null) return <code>{source}</code>
  return <span dangerouslySetInnerHTML={{ __html: html }} />
}

export const AzureRawBlock = Node.create({
  name: "azureRawBlock",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { raw: { default: "" } }
  },
  parseHTML() {
    return [{ tag: "div[data-azure-raw]", getAttrs: (el) => ({ raw: (el as HTMLElement).getAttribute("data-azure-raw") ?? "" }) }]
  },
  renderHTML({ HTMLAttributes, node }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-azure-raw": node.attrs.raw }), node.attrs.raw]
  },
  addNodeView() {
    return ReactNodeViewRenderer(RawBlockView)
  },
  markdownTokenizer: {
    name: "azureRawBlock",
    level: "block",
    start: blockStart,
    tokenize(src, tokens) {
      const m =
        TOC.exec(src) ??
        CONTAINER_LINE.exec(src) ??
        CONTAINER.exec(src) ??
        MATH.exec(src) ??
        HTML.exec(src) ??
        (tokens.length === 0 ? FRONT_MATTER.exec(src) : null)
      if (!m) return undefined
      return { type: "azureRawBlock", raw: m[0], text: m[0] }
    },
  },
  parseMarkdown(token, h) {
    return h.createNode("azureRawBlock", { raw: String(token.raw ?? "").replace(/\s+$/, "") })
  },
  renderMarkdown(node) {
    return String(node.attrs?.raw ?? "")
  },
})

// ---- inline atoms -------------------------------------------------------------------

const INLINE =
  /^(?:@<[^>\n]+>|\$(?![\s\d$])[^$\n]+?(?<!\s)\$(?!\d)|<!--[\s\S]*?-->|<\/?[A-Za-z][\w-]*(?:\s[^<>\n]*)?\/?>)/

function InlineView({ node, selected }: ReactNodeViewProps) {
  const raw = String(node.attrs.raw ?? "")
  const isMath = raw.startsWith("$")
  return (
    <NodeViewWrapper
      as="span"
      className={cn(
        "azure-inline mx-px rounded px-1 align-baseline font-mono text-[0.85em]",
        isMath ? "" : "bg-muted text-muted-foreground",
        selected && "ring-2 ring-ring",
      )}
      title={raw}
    >
      {isMath ? <MathView source={raw.slice(1, -1)} /> : raw.startsWith("@<") ? "@mention" : raw}
    </NodeViewWrapper>
  )
}

export const AzureInline = Node.create({
  name: "azureInline",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { raw: { default: "" } }
  },
  parseHTML() {
    return [{ tag: "span[data-azure-inline]", getAttrs: (el) => ({ raw: (el as HTMLElement).getAttribute("data-azure-inline") ?? "" }) }]
  },
  renderHTML({ HTMLAttributes, node }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-azure-inline": node.attrs.raw }), node.attrs.raw]
  },
  addNodeView() {
    return ReactNodeViewRenderer(InlineView)
  },
  markdownTokenizer: {
    name: "azureInline",
    level: "inline",
    start: (src) => {
      const m = /@<|\$|<[A-Za-z/!]/.exec(src)
      return m ? m.index : -1
    },
    tokenize(src) {
      const m = INLINE.exec(src)
      if (!m) return undefined
      return { type: "azureInline", raw: m[0], text: m[0] }
    },
  },
  parseMarkdown(token, h) {
    return h.createNode("azureInline", { raw: String(token.raw ?? "") })
  },
  renderMarkdown(node) {
    return String(node.attrs?.raw ?? "")
  },
})

// ---- images ---------------------------------------------------------------------------

const SIZED_IMAGE = /^!\[([^\]\n]*)\]\(\s*(\S+?)(?:\s+"([^"\n]*)")?\s+=(\d*x?\d*)\s*\)/

function ImageView({ node, selected }: ReactNodeViewProps) {
  const src = String(node.attrs.src ?? "")
  const pending = useMemo(() => attachmentUrl(src), [src])
  const [resolved, setResolved] = useState<{ src: string; url: string | null; failed: boolean } | null>(null)
  useEffect(() => {
    if (!pending) return
    let live = true
    pending
      .then((u) => live && setResolved({ src, url: u, failed: false }))
      .catch(() => live && setResolved({ src, url: null, failed: true }))
    return () => {
      live = false
    }
  }, [pending, src])
  const current = resolved?.src === src ? resolved : null
  const url = pending ? (current?.url ?? null) : src
  const failed = !!pending && !!current?.failed
  const size = String(node.attrs.size ?? "")
  const [w, hgt] = size.split("x")
  return (
    <NodeViewWrapper as="span" className={cn("inline-block max-w-full align-bottom", selected && "ring-2 ring-ring")}>
      {failed ? (
        <span className="rounded border border-dashed px-2 py-1 text-xs text-muted-foreground">Image not found: {src}</span>
      ) : url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={String(node.attrs.alt ?? "")}
          title={node.attrs.title ?? undefined}
          style={{ width: w ? `${w}px` : undefined, height: hgt ? `${hgt}px` : undefined }}
          className="max-w-full rounded"
          draggable={false}
        />
      ) : (
        <span className="text-xs text-muted-foreground">Loading image…</span>
      )}
    </NodeViewWrapper>
  )
}

export const AzureImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      size: { default: null },
    }
  },
  addNodeView() {
    return ReactNodeViewRenderer(ImageView)
  },
  markdownTokenizer: {
    name: "image",
    level: "inline",
    start: (src) => src.indexOf("!["),
    tokenize(src) {
      const m = SIZED_IMAGE.exec(src)
      if (!m) return undefined
      return { type: "image", raw: m[0], text: m[1], href: m[2], title: m[3] ?? null, azureSize: m[4] }
    },
  },
  parseMarkdown(token, h) {
    return h.createNode("image", {
      src: token.href,
      alt: token.text,
      title: token.title ?? null,
      size: (token as { azureSize?: string }).azureSize ?? null,
    })
  },
  renderMarkdown(node) {
    const a = node.attrs ?? {}
    const title = a.title ? ` "${a.title}"` : ""
    const size = a.size ? ` =${a.size}` : ""
    return `![${a.alt ?? ""}](${a.src ?? ""}${title}${size})`
  },
}).configure({ inline: true, allowBase64: false })

"use client"

// "/" command menu for the wiki editor: type `/` at the start of a line or
// after a space, filter by typing, pick with ↑ ↓ Enter (or click), Esc closes.
// Every item inserts syntax the Azure DevOps wiki renders.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type { Editor } from "@tiptap/react"
import {
  IconBlockquote,
  IconChartDots3,
  IconChevronsDown,
  IconH1,
  IconH2,
  IconH3,
  IconLayoutList,
  IconList,
  IconListCheck,
  IconListNumbers,
  IconListTree,
  IconMath,
  IconPhoto,
  IconPilcrow,
  IconSeparatorHorizontal,
  IconSourceCode,
  IconTable,
  IconVideo,
} from "@tabler/icons-react"
import { cn } from "@/lib/utils"

type Item = {
  id: string
  label: string
  hint: string
  keywords: string
  icon: React.ComponentType<{ className?: string }>
  run: (e: Editor) => void
}

const raw = (e: Editor, text: string) => e.chain().focus().insertContent({ type: "azureRawBlock", attrs: { raw: text } }).run()

function items(pickImage: () => void): Item[] {
  return [
    { id: "text", label: "Text", hint: "Plain paragraph", keywords: "paragraph p", icon: IconPilcrow, run: (e) => e.chain().focus().setParagraph().run() },
    { id: "h1", label: "Heading 1", hint: "#", keywords: "title h1", icon: IconH1, run: (e) => e.chain().focus().setHeading({ level: 1 }).run() },
    { id: "h2", label: "Heading 2", hint: "##", keywords: "subtitle h2", icon: IconH2, run: (e) => e.chain().focus().setHeading({ level: 2 }).run() },
    { id: "h3", label: "Heading 3", hint: "###", keywords: "h3", icon: IconH3, run: (e) => e.chain().focus().setHeading({ level: 3 }).run() },
    { id: "bullet", label: "Bulleted list", hint: "-", keywords: "ul unordered", icon: IconList, run: (e) => e.chain().focus().toggleBulletList().run() },
    { id: "numbered", label: "Numbered list", hint: "1.", keywords: "ol ordered", icon: IconListNumbers, run: (e) => e.chain().focus().toggleOrderedList().run() },
    { id: "task", label: "Checklist", hint: "- [ ]", keywords: "todo task checkbox", icon: IconListCheck, run: (e) => e.chain().focus().toggleTaskList().run() },
    { id: "quote", label: "Quote", hint: ">", keywords: "blockquote", icon: IconBlockquote, run: (e) => e.chain().focus().toggleBlockquote().run() },
    { id: "code", label: "Code block", hint: "```", keywords: "snippet pre", icon: IconSourceCode, run: (e) => e.chain().focus().toggleCodeBlock().run() },
    { id: "table", label: "Table", hint: "3 × 3", keywords: "grid", icon: IconTable, run: (e) => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    { id: "divider", label: "Divider", hint: "---", keywords: "hr rule line separator", icon: IconSeparatorHorizontal, run: (e) => e.chain().focus().setHorizontalRule().run() },
    { id: "image", label: "Image", hint: "Upload", keywords: "picture photo screenshot", icon: IconPhoto, run: () => pickImage() },
    { id: "toc", label: "Table of contents", hint: "[[_TOC_]]", keywords: "toc contents", icon: IconListTree, run: (e) => raw(e, "[[_TOC_]]") },
    { id: "tosp", label: "Sub-pages list", hint: "[[_TOSP_]]", keywords: "tosp children subpages", icon: IconLayoutList, run: (e) => raw(e, "[[_TOSP_]]") },
    {
      id: "mermaid",
      label: "Mermaid diagram",
      hint: "::: mermaid",
      keywords: "diagram flowchart chart graph sequence",
      icon: IconChartDots3,
      run: (e) => raw(e, "::: mermaid\ngraph TD\n  A[Start] --> B[End]\n:::"),
    },
    { id: "math", label: "Math block", hint: "$$", keywords: "formula equation latex katex", icon: IconMath, run: (e) => raw(e, "$$\nE = mc^2\n$$") },
    {
      id: "details",
      label: "Collapsible section",
      hint: "<details>",
      keywords: "details summary toggle expand collapse",
      icon: IconChevronsDown,
      run: (e) =>
        e
          .chain()
          .focus()
          .insertContent([
            { type: "azureRawBlock", attrs: { raw: "<details>\n<summary>Details</summary>" } },
            { type: "paragraph", content: [{ type: "text", text: "Hidden content" }] },
            { type: "azureRawBlock", attrs: { raw: "</details>" } },
          ])
          .run(),
    },
    {
      id: "video",
      label: "Video",
      hint: "::: video",
      keywords: "youtube embed",
      icon: IconVideo,
      run: (e) => raw(e, '::: video\n<iframe width="640" height="360" src="https://www.youtube.com/embed/VIDEO_ID" allowfullscreen style="border:none"></iframe>\n:::'),
    },
  ]
}

type Open = { from: number; to: number; query: string; left: number; top: number; bottom: number }

/** `/query` right before the cursor, at a line start or after whitespace. */
function findTrigger(editor: Editor): Omit<Open, "left" | "top" | "bottom"> | null {
  const { state } = editor
  const sel = state.selection
  if (!sel.empty) return null
  const $from = sel.$from
  if (!$from.parent.isTextblock || $from.parent.type.name === "codeBlock") return null
  const before = $from.parent.textBetween(0, $from.parentOffset, "\n", "￼")
  const m = /(?:^|\s)\/([\w-]{0,24})$/.exec(before)
  if (!m) return null
  const len = m[1].length + 1
  return { from: sel.from - len, to: sel.from, query: m[1].toLowerCase() }
}

export function SlashMenu({ editor, pickImage }: { editor: Editor | null; pickImage: () => void }) {
  const [open, setOpen] = useState<Open | null>(null)
  const [active, setActive] = useState(0)
  const dismissedAt = useRef<number | null>(null)
  const list = useRef<HTMLDivElement>(null)

  const all = useMemo(() => items(pickImage), [pickImage])
  const shown = useMemo(() => {
    if (!open) return []
    const q = open.query
    if (!q) return all
    return all.filter((i) => i.label.toLowerCase().includes(q) || i.keywords.includes(q) || i.id.startsWith(q))
  }, [all, open])

  // Follow the editor: open while `/query` sits before the cursor.
  useEffect(() => {
    if (!editor) return
    const update = () => {
      const t = editor.isEditable && editor.isFocused ? findTrigger(editor) : null
      if (!t || dismissedAt.current === t.from) {
        if (!t) dismissedAt.current = null
        setOpen(null)
        return
      }
      const c = editor.view.coordsAtPos(t.from)
      setOpen((prev) => {
        if (!prev || prev.query !== t.query) setActive(0)
        return { ...t, left: c.left, top: c.top, bottom: c.bottom }
      })
    }
    const close = () => setTimeout(() => setOpen(null), 120)
    editor.on("transaction", update)
    editor.on("blur", close)
    return () => {
      editor.off("transaction", update)
      editor.off("blur", close)
    }
  }, [editor])

  const choose = useCallback(
    (item: Item | undefined) => {
      if (!editor || !open || !item) return
      editor.chain().focus().deleteRange({ from: open.from, to: open.to }).run()
      setOpen(null)
      item.run(editor)
    },
    [editor, open],
  )

  // Keys go to the menu before ProseMirror sees them.
  useEffect(() => {
    if (!editor || !open) return
    const dom = editor.view.dom
    const onKey = (e: KeyboardEvent) => {
      if (!shown.length && e.key !== "Escape") return
      if (e.key === "ArrowDown") setActive((a) => (a + 1) % shown.length)
      else if (e.key === "ArrowUp") setActive((a) => (a - 1 + shown.length) % shown.length)
      else if (e.key === "Enter" || e.key === "Tab") choose(shown[Math.min(active, shown.length - 1)])
      else if (e.key === "Escape") {
        dismissedAt.current = open.from
        setOpen(null)
      } else return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    dom.addEventListener("keydown", onKey, true)
    return () => dom.removeEventListener("keydown", onKey, true)
  }, [editor, open, shown, active, choose])

  useLayoutEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" })
  }, [active])

  if (!open || !shown.length || typeof document === "undefined") return null
  const height = Math.min(320, shown.length * 34 + 8)
  const below = open.bottom + 6 + height < window.innerHeight
  const style: React.CSSProperties = {
    left: Math.min(open.left, window.innerWidth - 272),
    top: below ? open.bottom + 6 : Math.max(8, open.top - 6 - height),
  }

  return createPortal(
    <div
      ref={list}
      role="listbox"
      aria-label="Insert block"
      style={style}
      className="fixed z-50 max-h-80 w-64 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg"
      onMouseDown={(e) => e.preventDefault()}
    >
      {shown.map((item, i) => {
        const Icon = item.icon
        return (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={i === active}
            data-index={i}
            onMouseEnter={() => setActive(i)}
            onClick={() => choose(item)}
            className={cn(
              "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs",
              i === active ? "bg-accent text-accent-foreground" : "hover:bg-muted",
            )}
          >
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex-1 truncate">{item.label}</span>
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{item.hint}</span>
          </button>
        )
      })}
    </div>,
    document.body,
  )
}

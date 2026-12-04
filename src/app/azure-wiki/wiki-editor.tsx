"use client"

// Rich-text editor for one wiki page: Tiptap with only the formatting the
// Azure DevOps wiki renders (no underline, highlight or footnotes), markdown
// in and out. Pasted or dropped images become local attachments that the next
// publish uploads.

import { useCallback, useEffect, useRef, useState } from "react"
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { Markdown } from "@tiptap/markdown"
import Placeholder from "@tiptap/extension-placeholder"
import { TableKit } from "@tiptap/extension-table"
import { TaskItem, TaskList } from "@tiptap/extension-list"
import {
  IconArrowBackUp,
  IconArrowForwardUp,
  IconBlockquote,
  IconBold,
  IconCode,
  IconChartDots3,
  IconColumnInsertRight,
  IconColumnRemove,
  IconH1,
  IconH2,
  IconH3,
  IconItalic,
  IconLink,
  IconList,
  IconListCheck,
  IconListNumbers,
  IconListTree,
  IconMath,
  IconPhoto,
  IconRowInsertBottom,
  IconRowRemove,
  IconSeparatorHorizontal,
  IconSourceCode,
  IconStrikethrough,
  IconTable,
  IconTableOff,
} from "@tabler/icons-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Separator } from "@/components/ui/separator"
import { errorMessage } from "@/lib/settings"
import { wikiAttachmentAdd } from "@/lib/wiki"
import { cn } from "@/lib/utils"
import { AzureImage, AzureInline, AzureRawBlock } from "./azure-md"
import { SlashMenu } from "./slash-menu"

const readAsDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })

async function insertImages(editor: Editor, files: File[], pos?: number) {
  for (const file of files) {
    try {
      const src = await wikiAttachmentAdd(file.name || "image.png", await readAsDataUrl(file))
      const node = { type: "image", attrs: { src, alt: file.name.replace(/\.[^.]+$/, "") } }
      if (pos != null) editor.chain().focus().insertContentAt(pos, node).run()
      else editor.chain().focus().insertContent(node).run()
    } catch (e) {
      toast.error(errorMessage(e))
    }
  }
}

export function useWikiEditor({
  onDirty,
  editable,
}: {
  onDirty: () => void
  editable: boolean
}) {
  const dirtyRef = useRef(onDirty)
  useEffect(() => {
    dirtyRef.current = onDirty
  })
  const editor = useEditor({
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    editable,
    contentType: "markdown",
    content: "",
    extensions: [
      StarterKit.configure({
        underline: false,
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        link: { openOnClick: false, autolink: true },
      }),
      Markdown.configure({ markedOptions: { gfm: true } }),
      TableKit.configure({ table: { resizable: false } }),
      TaskList,
      TaskItem.configure({ nested: true }),
      AzureImage,
      AzureRawBlock,
      AzureInline,
      Placeholder.configure({ placeholder: "Start writing, or type / for blocks…" }),
    ],
    editorProps: {
      attributes: { class: "wiki-editor selectable outline-none" },
      handlePaste: (view, event) => {
        const files = [...(event.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"))
        if (!files.length || !editorRef.current) return false
        event.preventDefault()
        void insertImages(editorRef.current, files)
        return true
      },
      handleDrop: (view, event) => {
        const files = [...(event.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith("image/"))
        if (!files.length || !editorRef.current) return false
        event.preventDefault()
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
        void insertImages(editorRef.current, files, pos)
        return true
      },
    },
    onCreate: ({ editor: e }) => {
      // Escape only what would change meaning: `snake_case` stays as typed.
      const m = e.markdown as unknown as { escapeMarkdownSyntax?: (t: string) => string } | undefined
      if (m) m.escapeMarkdownSyntax = (t) => t.replace(/[\\`*[\]~]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, (c) => `\\${c}`)
    },
    onUpdate: ({ transaction }) => {
      if (transaction.docChanged && !transaction.getMeta("wikiLoad")) dirtyRef.current()
    },
  })
  const editorRef = useRef<Editor | null>(null)
  useEffect(() => {
    editorRef.current = editor
  }, [editor])
  useEffect(() => {
    editor?.setEditable(editable)
  }, [editor, editable])
  return editor
}

/** The document as markdown, with runs of blank lines (outside code) collapsed as Azure shows them. */
export function editorMarkdown(editor: Editor) {
  const out: string[] = []
  let fence: string | null = null
  let blank = 0
  for (const line of editor.getMarkdown().split("\n")) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (f && f[0] === fence[0] && f.length >= fence.length) fence = null
      out.push(line)
      continue
    }
    if (f) fence = f
    if (!line.trim()) {
      if (++blank > 1) continue
    } else blank = 0
    out.push(line)
  }
  return out.join("\n").replace(/^\n+/, "").replace(/\n+$/, "")
}

/** Replaces the document without marking it changed. */
export function loadMarkdown(editor: Editor, md: string) {
  editor
    .chain()
    .command(({ tr }) => {
      tr.setMeta("wikiLoad", true).setMeta("addToHistory", false)
      return true
    })
    .setContent(md, { contentType: "markdown", emitUpdate: false })
    .run()
}

function Tool({
  title,
  active,
  disabled,
  onClick,
  children,
}: {
  title: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(active && "bg-accent text-accent-foreground")}
    >
      {children}
    </Button>
  )
}

function LinkButton({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState(false)
  const [href, setHref] = useState("")
  const apply = () => {
    const chain = editor.chain().focus().extendMarkRange("link")
    if (href.trim()) chain.setLink({ href: href.trim() }).run()
    else chain.unsetLink().run()
    setOpen(false)
  }
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (o) setHref(String(editor.getAttributes("link").href ?? ""))
      }}
    >
      <PopoverTrigger
        render={
          <Button type="button" variant="ghost" size="icon-sm" title="Link" aria-label="Link" onMouseDown={(e) => e.preventDefault()} />
        }
      >
        <IconLink />
      </PopoverTrigger>
      <PopoverContent className="w-80 p-2">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            apply()
          }}
        >
          <Input
            autoFocus
            value={href}
            onChange={(e) => setHref(e.target.value)}
            placeholder="/Parent/Page-Name or https://…"
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm">
            Apply
          </Button>
        </form>
        <p className="mt-1.5 text-[11px] text-muted-foreground">Link wiki pages by path. Leave empty to remove the link.</p>
      </PopoverContent>
    </Popover>
  )
}

export function WikiToolbar({
  editor,
  source,
  onToggleSource,
  disabled,
}: {
  editor: Editor | null
  source: boolean
  onToggleSource: () => void
  disabled?: boolean
}) {
  const fileInput = useRef<HTMLInputElement>(null)
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) =>
      e
        ? {
            bold: e.isActive("bold"),
            italic: e.isActive("italic"),
            strike: e.isActive("strike"),
            code: e.isActive("code"),
            h1: e.isActive("heading", { level: 1 }),
            h2: e.isActive("heading", { level: 2 }),
            h3: e.isActive("heading", { level: 3 }),
            bullet: e.isActive("bulletList"),
            ordered: e.isActive("orderedList"),
            task: e.isActive("taskList"),
            quote: e.isActive("blockquote"),
            codeBlock: e.isActive("codeBlock"),
            table: e.isActive("table"),
            undo: e.can().undo(),
            redo: e.can().redo(),
          }
        : null,
  })
  const rich = !!editor && !!s && !source && !disabled
  const c = () => editor!.chain().focus()
  const raw = (text: string) => c().insertContent({ type: "azureRawBlock", attrs: { raw: text } }).run()

  return (
    <div className="flex flex-wrap items-center gap-0.5 border-b px-2 py-1">
      <Tool title="Undo" disabled={!rich || !s?.undo} onClick={() => c().undo().run()}>
        <IconArrowBackUp />
      </Tool>
      <Tool title="Redo" disabled={!rich || !s?.redo} onClick={() => c().redo().run()}>
        <IconArrowForwardUp />
      </Tool>
      <Separator orientation="vertical" className="mx-1 h-5" />
      <Tool title="Heading 1" active={s?.h1} disabled={!rich} onClick={() => c().toggleHeading({ level: 1 }).run()}>
        <IconH1 />
      </Tool>
      <Tool title="Heading 2" active={s?.h2} disabled={!rich} onClick={() => c().toggleHeading({ level: 2 }).run()}>
        <IconH2 />
      </Tool>
      <Tool title="Heading 3" active={s?.h3} disabled={!rich} onClick={() => c().toggleHeading({ level: 3 }).run()}>
        <IconH3 />
      </Tool>
      <Separator orientation="vertical" className="mx-1 h-5" />
      <Tool title="Bold" active={s?.bold} disabled={!rich} onClick={() => c().toggleBold().run()}>
        <IconBold />
      </Tool>
      <Tool title="Italic" active={s?.italic} disabled={!rich} onClick={() => c().toggleItalic().run()}>
        <IconItalic />
      </Tool>
      <Tool title="Strikethrough" active={s?.strike} disabled={!rich} onClick={() => c().toggleStrike().run()}>
        <IconStrikethrough />
      </Tool>
      <Tool title="Inline code" active={s?.code} disabled={!rich} onClick={() => c().toggleCode().run()}>
        <IconCode />
      </Tool>
      {rich ? <LinkButton editor={editor!} /> : <Tool title="Link" disabled onClick={() => {}}><IconLink /></Tool>}
      <Separator orientation="vertical" className="mx-1 h-5" />
      <Tool title="Bulleted list" active={s?.bullet} disabled={!rich} onClick={() => c().toggleBulletList().run()}>
        <IconList />
      </Tool>
      <Tool title="Numbered list" active={s?.ordered} disabled={!rich} onClick={() => c().toggleOrderedList().run()}>
        <IconListNumbers />
      </Tool>
      <Tool title="Checklist" active={s?.task} disabled={!rich} onClick={() => c().toggleTaskList().run()}>
        <IconListCheck />
      </Tool>
      <Tool title="Quote" active={s?.quote} disabled={!rich} onClick={() => c().toggleBlockquote().run()}>
        <IconBlockquote />
      </Tool>
      <Tool title="Code block" active={s?.codeBlock} disabled={!rich} onClick={() => c().toggleCodeBlock().run()}>
        <IconSourceCode />
      </Tool>
      <Tool title="Horizontal rule" disabled={!rich} onClick={() => c().setHorizontalRule().run()}>
        <IconSeparatorHorizontal />
      </Tool>
      <Separator orientation="vertical" className="mx-1 h-5" />
      {s?.table && rich ? (
        <>
          <Tool title="Add row" disabled={!rich} onClick={() => c().addRowAfter().run()}>
            <IconRowInsertBottom />
          </Tool>
          <Tool title="Add column" disabled={!rich} onClick={() => c().addColumnAfter().run()}>
            <IconColumnInsertRight />
          </Tool>
          <Tool title="Delete row" disabled={!rich} onClick={() => c().deleteRow().run()}>
            <IconRowRemove />
          </Tool>
          <Tool title="Delete column" disabled={!rich} onClick={() => c().deleteColumn().run()}>
            <IconColumnRemove />
          </Tool>
          <Tool title="Delete table" disabled={!rich} onClick={() => c().deleteTable().run()}>
            <IconTableOff />
          </Tool>
        </>
      ) : (
        <Tool title="Table" disabled={!rich} onClick={() => c().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>
          <IconTable />
        </Tool>
      )}
      <Tool title="Image" disabled={!rich} onClick={() => fileInput.current?.click()}>
        <IconPhoto />
      </Tool>
      <Tool title="Table of contents ([[_TOC_]])" disabled={!rich} onClick={() => raw("[[_TOC_]]")}>
        <IconListTree />
      </Tool>
      <Tool title="Mermaid diagram" disabled={!rich} onClick={() => raw("::: mermaid\ngraph TD\n  A[Start] --> B[End]\n:::")}>
        <IconChartDots3 />
      </Tool>
      <Tool title="Math block" disabled={!rich} onClick={() => raw("$$\nE = mc^2\n$$")}>
        <IconMath />
      </Tool>
      <div className="flex-1" />
      <Button
        type="button"
        variant={source ? "secondary" : "ghost"}
        size="sm"
        disabled={disabled}
        onClick={onToggleSource}
        title="Edit the page's markdown source"
      >
        <IconSourceCode /> Markdown
      </Button>
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ""
          if (editor && files.length) void insertImages(editor, files)
        }}
      />
    </div>
  )
}

export function WikiEditorContent({ editor, className }: { editor: Editor | null; className?: string }) {
  const fileInput = useRef<HTMLInputElement>(null)
  const pickImage = useCallback(() => fileInput.current?.click(), [])
  return (
    <>
      <EditorContent editor={editor} className={className} />
      <SlashMenu editor={editor} pickImage={pickImage} />
      <input
        ref={fileInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ""
          if (editor && files.length) void insertImages(editor, files)
        }}
      />
    </>
  )
}

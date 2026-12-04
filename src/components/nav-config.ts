import {
  IconHome,
  IconGitBranch,
  IconRocket,
  IconSettings,
  IconBoxMultiple,
  IconBrowserCheck,
  IconGitCompare,
  IconBolt,
  IconTable,
  IconArrowsExchange,
  IconSitemap,
  IconSparkles,
  IconFileText,
  IconServer,
  IconUpload,
  IconShieldLock,
  IconBinaryTree,
  IconClockPlay,
  IconApi,
  IconPackages,
  IconBook,
} from "@tabler/icons-react"
import { moduleEnabled } from "@/lib/modules"

export interface NavItem {
  title: string
  href: string
  icon: React.ComponentType<{ className?: string }>
  badge?: string
}

export interface NavSection {
  title: string
  items: NavItem[]
}

/** Single source for sidebar groups and title-bar breadcrumbs. */
export const navSections: NavSection[] = [
  {
    title: "Workspace",
    items: [
      { title: "Home", href: "/", icon: IconHome },
      { title: "AI Assistant", href: "/assistant", icon: IconSparkles },
      { title: "TWX Repository", href: "/repo", icon: IconGitBranch },
      { title: "Windchill Repository", href: "/repo2", icon: IconGitBranch },
      { title: "Azure Wiki", href: "/azure-wiki", icon: IconBook },
    ],
  },
  {
    title: "ThingWorx",
    items: [
      { title: "Entities", href: "/twx-entities", icon: IconBoxMultiple },
      { title: "Services", href: "/twx-services", icon: IconBolt },
      { title: "Flows", href: "/twx-flow", icon: IconSitemap },
      { title: "Migrate", href: "/twx-migrate", icon: IconArrowsExchange },
      { title: "Logs", href: "/twx-logs", icon: IconFileText },
      { title: "Server", href: "/twx-server", icon: IconServer },
      { title: "Import", href: "/twx-import", icon: IconUpload },
      { title: "Access & Mashups", href: "/twx-access", icon: IconShieldLock },
      { title: "Dependencies", href: "/twx-deps", icon: IconBinaryTree },
    ],
  },
  {
    title: "Windchill",
    items: [{ title: "REST API", href: "/wc-api", icon: IconApi }],
  },
  {
    title: "Tools",
    items: [
      { title: "JSON to Table", href: "/json-table", icon: IconTable },
      { title: "Compare", href: "/compare", icon: IconGitCompare },
      { title: "Deploy", href: "/deploy", icon: IconRocket },
      { title: "Automation", href: "/automation", icon: IconClockPlay },
      { title: "App Tests", href: "/app-tests", icon: IconBrowserCheck },
    ],
  },
  {
    title: "System",
    items: [
      { title: "Build Editions", href: "/editions", icon: IconPackages },
      { title: "Settings", href: "/settings", icon: IconSettings },
    ],
  },
]

/** The nav this build shows: sections and items its edition left out are gone. */
export const visibleNavSections: NavSection[] = navSections
  .map((section) => ({ ...section, items: section.items.filter((i) => moduleEnabled(i.href)) }))
  .filter((section) => section.items.length > 0)

export function isNavActive(pathname: string, href: string) {
  if (href === "/") return pathname === "/"
  return pathname === href || pathname.startsWith(`${href}/`)
}

export function findNavItem(pathname: string) {
  for (const section of navSections) {
    const item = section.items.find((i) => isNavActive(pathname, i.href))
    if (item) return { section, item }
  }
  return undefined
}

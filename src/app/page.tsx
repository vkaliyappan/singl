import Link from "next/link"
import { IconArrowRight } from "@tabler/icons-react"
import { Button } from "@/components/ui/button"
import { BrandMark } from "@/components/brand"
import { WorldClock } from "@/components/world-clock"
import { TeamsPresenceKeeper } from "@/components/teams-presence-keeper"
import { ServerHealthTiles } from "@/components/server-health-tiles"
import { visibleNavSections } from "@/components/nav-config"
import { editionName, isFullBuild, moduleEnabled } from "@/lib/modules"

/** "Get started": the repository page, or an edition's first page. */
const START_HREF = isFullBuild
  ? "/repo"
  : (visibleNavSections.flatMap((s) => s.items).find((i) => i.href !== "/" && i.href !== "/settings")?.href ?? "/settings")

export default function Home() {
  return (
    <div className="relative flex h-full flex-1 flex-col overflow-y-auto">
      {/* Ambient backdrop */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[400px]"
        style={{
          background:
            "radial-gradient(60% 100% at 20% 0%, color-mix(in oklch, var(--primary) 12%, transparent) 0%, transparent 70%)",
        }}
      />

      <div className="relative mx-auto flex w-full max-w-6xl flex-1 flex-col justify-start gap-4 px-6 py-4 lg:px-8 lg:py-6">
        {/* Hero + world clock */}
        <div className="grid items-center gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
          <div className="flex flex-col items-start gap-4">
            <BrandMark className="size-10 rounded-xl" />

            <div className="flex flex-col gap-2">
              <h1 className="font-heading text-3xl font-semibold leading-tight tracking-tight sm:text-4xl lg:text-4xl">
                Singl Workspace
              </h1>
              <p className="max-w-lg text-sm leading-6 text-muted-foreground">
                {isFullBuild
                  ? "Sync ThingWorx entities with Git. Manage environments, explore definitions, and track changes across versions with ease."
                  : `${editionName} edition of singl.`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-0">
              <Button
                render={<Link href={START_HREF} />}
                nativeButton={false}
                size="default"
                className="h-8 gap-2 rounded-full px-4 text-xs font-semibold shadow-xs"
              >
                Get started <IconArrowRight size={13} />
              </Button>
              <Button
                render={<Link href="/settings" />}
                nativeButton={false}
                size="default"
                variant="outline"
                className="h-8 gap-2 rounded-full px-4 text-xs font-semibold"
              >
                Settings
              </Button>
            </div>
          </div>

          <WorldClock />
        </div>

        {moduleEnabled("/twx-server") && <ServerHealthTiles />}

        <TeamsPresenceKeeper />
      </div>
    </div>
  )
}

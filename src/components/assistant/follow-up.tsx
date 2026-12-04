"use client";

import { useCallback, useEffect, useState } from "react";
import { IconClockPlay, IconSteeringWheel } from "@tabler/icons-react";
import { cn } from "@/lib/utils";

/** What Enter does while the assistant is still answering. */
export type FollowUpMode = "queue" | "steer";

const STORE_KEY = "singl.assistant.followUp";

function read(): FollowUpMode {
  try {
    return localStorage.getItem(STORE_KEY) === "queue" ? "queue" : "steer";
  } catch {
    return "steer";
  }
}

/** The follow-up preference, remembered across messages and restarts. */
export function useFollowUp() {
  const [mode, setModeState] = useState<FollowUpMode>("steer");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read after mount to avoid SSR mismatch
    setModeState(read());
  }, []);
  const setMode = useCallback((m: FollowUpMode) => {
    setModeState(m);
    try {
      localStorage.setItem(STORE_KEY, m);
    } catch {}
  }, []);
  return { mode, setMode };
}

const TITLE: Record<FollowUpMode, string> = {
  steer:
    "Steer: a message sent mid-answer is read by the model before its next step. Click to queue instead.",
  queue:
    "Queue: a message sent mid-answer waits and is sent when the answer finishes. Click to steer instead.",
};

/** Providers whose running answer reads messages sent mid-answer. */
const STEERABLE = ["anthropic", "openrouter", "claude"];
export const canSteer = (provider: string) => STEERABLE.includes(provider);

const PROVIDER_TITLES: Record<string, string> = {
  codex: "Codex CLI",
  antigravity: "Antigravity CLI",
  copilot: "GitHub Copilot CLI",
};
export const providerTitle = (provider: string) => PROVIDER_TITLES[provider] ?? provider;

export function FollowUpToggle({
  mode,
  onChange,
  blockedBy,
}: {
  mode: FollowUpMode;
  onChange: (m: FollowUpMode) => void;
  /** Set while a turn that can't be steered runs: the toggle shows Queue and is locked. */
  blockedBy?: string;
}) {
  const Glyph = mode === "steer" ? IconSteeringWheel : IconClockPlay;
  return (
    <button
      type="button"
      aria-label={`While answering: ${mode}`}
      title={
        blockedBy
          ? `Queue: this answer runs on ${blockedBy}, which can't take messages mid-answer. Steering works with Claude Code and the API providers; the model you pick now applies from the next message.`
          : TITLE[mode]
      }
      disabled={!!blockedBy}
      onClick={() => onChange(mode === "steer" ? "queue" : "steer")}
      className={cn(
        "flex h-8 shrink-0 items-center gap-2 rounded-full px-2 text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent",
      )}
    >
      <Glyph className="size-4 shrink-0" />
      <span className="hidden @md:inline">{mode === "steer" ? "Steer" : "Queue"}</span>
    </button>
  );
}

"use client";

// A tool needs a login the user has not done (an MCP server that wants OAuth,
// a Windchill environment with no or an expired SSO session). The tool call
// waits; this card signs in with the app's own sign-in flows and then tells
// the assistant to carry on (`assistant_sign_in_reply`).

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { IconCircleCheckFilled, IconLock, IconRefresh } from "@tabler/icons-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { setAssistantOpen } from "@/components/assistant/dock";
import {
  assistantMcpSignIn,
  assistantSignInReply,
  onAssistantEvent,
  type SignInTarget,
} from "@/lib/assistant/api";
import { isTauri } from "@/lib/clock-widget";
import { errorMessage } from "@/lib/settings";
import { wcLoginCancel, wcLoginPoll, wcLoginRestart, wcLoginStart } from "@/lib/windchill";

export type SignInRequest = { requestId: string; chatId: string | null; target: SignInTarget };

// ---- store ----

const NONE: SignInRequest[] = [];
let requests = NONE;
const listeners = new Set<() => void>();
let listening = false;

function publish(next: SignInRequest[]) {
  requests = next.length ? next : NONE;
  listeners.forEach((l) => l());
}

/** Starts listening for sign-in requests. Called by the dock, which is always
 *  mounted, so a request opens the panel even while it is closed. */
export function watchSignIns() {
  if (listening || !isTauri()) return;
  listening = true;
  onAssistantEvent((e) => {
    if (e.type === "signInRequest") {
      if (requests.some((r) => r.requestId === e.requestId)) return;
      publish([...requests, { requestId: e.requestId, chatId: e.chatId, target: e.target }]);
      setAssistantOpen(true);
      toast(`Sign in to ${e.target.label}`, {
        id: e.requestId,
        description: "The assistant is waiting. Use the Sign in button in the assistant panel.",
        duration: Infinity,
      });
    } else if (e.type === "signInResolved") {
      publish(requests.filter((r) => r.requestId !== e.requestId));
      toast.dismiss(e.requestId);
    }
  }).catch(() => {
    listening = false;
  });
}

function useSignIns(): SignInRequest[] {
  useEffect(watchSignIns, []);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => requests,
    () => NONE,
  );
}

export function SignInCards({ chatId }: { chatId: string | null }) {
  const all = useSignIns();
  return (
    <>
      {all
        .filter((r) => r.chatId === null || r.chatId === chatId)
        .map((r) => (
          <SignInCard key={r.requestId} request={r} />
        ))}
    </>
  );
}

// ---- card ----

type Phase = "idle" | "signing" | "done";

function SignInCard({ request }: { request: SignInRequest }) {
  const { target } = request;
  const [phase, setPhase] = useState<Phase>("idle");
  const [note, setNote] = useState("");
  const stopped = useRef(false);

  useEffect(
    () => () => {
      stopped.current = true;
    },
    [],
  );

  const finish = async (ok: boolean) => {
    try {
      await assistantSignInReply(request.requestId, ok);
    } catch (e) {
      toast.error(errorMessage(e));
    }
    publish(requests.filter((r) => r.requestId !== request.requestId));
    toast.dismiss(request.requestId);
  };

  /** Windchill: open the login window, then poll until it saved the login. */
  const signInWindchill = async () => {
    let st = await wcLoginStart(target.id);
    setNote(st.message);
    while (!stopped.current && st.loginOpen) {
      await new Promise((r) => setTimeout(r, 2500));
      st = await wcLoginPoll(target.id);
      setNote(st.message);
    }
    return !!st.valid;
  };

  const signIn = async () => {
    setPhase("signing");
    setNote(target.kind === "mcp" ? "Finish signing in in the browser window…" : "Opening the sign-in window…");
    try {
      const ok = target.kind === "mcp" ? (await assistantMcpSignIn(target.id), true) : await signInWindchill();
      if (stopped.current) return;
      if (!ok) {
        setPhase("idle");
        setNote("Not signed in yet. Try again, or Cancel.");
        return;
      }
      setPhase("done");
      setNote("Signed in. Continuing…");
      await finish(true);
    } catch (e) {
      if (stopped.current) return;
      setPhase("idle");
      setNote(errorMessage(e));
    }
  };

  const cancel = async () => {
    stopped.current = true;
    if (target.kind === "windchill") await wcLoginCancel(target.id).catch(() => {});
    await finish(false);
  };

  return (
    <div
      role="group"
      aria-label={`Sign in to ${target.label}`}
      className="my-2 rounded-md border border-warning/40 bg-warning/5 p-2 text-xs"
    >
      <div className="mb-2 flex items-center gap-2">
        {phase === "done" ? (
          <IconCircleCheckFilled className="size-4 text-success" />
        ) : (
          <IconLock className="size-4 text-warning" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs font-medium">Sign in to {target.label}</span>
      </div>
      <p className="mb-2 break-words text-muted-foreground">
        {target.message || "This tool needs you to sign in first."} The assistant continues once you are signed in.
      </p>
      {note && (
        <p className="mb-2 flex items-center gap-2 break-words" role="status">
          {phase === "signing" && <Spinner className="size-4" />}
          {note}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {phase !== "signing" ? (
          <Button size="xs" disabled={phase === "done"} onClick={() => void signIn()}>
            Sign in
          </Button>
        ) : (
          target.kind === "windchill" && (
            <Button
              size="xs"
              variant="outline"
              title="Clear the login window's cookies and start sign-in again"
              onClick={() => wcLoginRestart(target.id).then((st) => setNote(st.message)).catch((e) => setNote(errorMessage(e)))}
            >
              <IconRefresh /> Restart sign-in
            </Button>
          )
        )}
        <Button size="xs" variant="ghost" disabled={phase === "done"} onClick={() => void cancel()}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

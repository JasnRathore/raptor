import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { BridgeEvent } from "@/bridge";

type Choice = { label: string; run: () => void; primary?: boolean };

/** What Escape does for a prompt, or null when it cannot be dismissed. */
export function dismiss(q: BridgeEvent, send: (message: object) => void): (() => void) | null {
  if (q.type === "pick") return () => send({ type: "picked", id: q.id, index: null });
  const answer = (value: string | null) => () => send({ type: "answer", id: q.id, value });
  if (["approval", "write-approval", "confirm"].includes(q.kind)) return answer("n");
  return q.cancellable ? answer(null) : null;
}

export function PromptCard({ q, send }: { q: BridgeEvent; send: (message: object) => void }) {
  const c = q.context ?? {};
  const [value, setValue] = useState("");
  const box = useRef<HTMLDivElement>(null);
  // Focus the field or the first (safe) button, never an "allow" button.
  // A text question focuses its field; anything else focuses the first (safe) button.
  useEffect(() => box.current?.querySelector<HTMLElement>(q.kind === "approval" || q.kind === "write-approval" ? "button" : "input, button")?.focus(), []);
  const answer = (v: string | null) => () => send({ type: "answer", id: q.id, value: v });
  // Arrows move between the choices. Left and Right stay with the caret inside a text field.
  const arrows = (e: React.KeyboardEvent) => {
    const typing = e.target instanceof HTMLInputElement;
    const by = e.key === "ArrowUp" || (!typing && e.key === "ArrowLeft") ? -1 : e.key === "ArrowDown" || (!typing && e.key === "ArrowRight") ? 1 : 0;
    if (!by) return;
    const all = [...box.current!.querySelectorAll<HTMLElement>("input, button")];
    all[(all.indexOf(e.target as HTMLElement) + by + all.length) % all.length]?.focus();
    e.preventDefault();
  };
  let title: string = q.prompt ?? q.title;
  let code = "";
  let field = false;
  let choices: Choice[];
  if (q.type === "pick") {
    choices = [...q.items.map((label: string, index: number) => ({ label, run: () => send({ type: "picked", id: q.id, index }) })), { label: "Cancel", run: dismiss(q, send)! }];
  } else if (q.kind === "approval") {
    title = "Run this command?" + (c.cwd ? "  in " + c.cwd : "");
    code = c.command;
    choices = [
      { label: "Deny", run: answer("n") },
      { label: c.prefix ? `Always allow "${c.prefix}"` : "Always allow", run: answer("a") },
      { label: "Allow all this session", run: answer("s") },
      { label: "Allow once", run: answer("y"), primary: true },
    ];
  } else if (q.kind === "write-approval") {
    title = `Apply this change?  ${c.tool} ${c.path}`;
    code = c.preview.join("\n");
    choices = [{ label: "Deny", run: answer("n") }, ...(c.forced ? [] : [{ label: "Apply all this session", run: answer("a") }]), { label: "Apply", run: answer("y"), primary: true }];
  } else if (q.kind === "confirm") {
    choices = [{ label: "No", run: answer("n") }, { label: "Yes", run: answer("y"), primary: true }];
  } else {
    title = c.type === "login" ? "Sign in: paste your sessionKey, or send it empty to use a browser." : c.question ?? q.prompt;
    field = true;
    choices = [...(c.options ?? []).map((o: string) => ({ label: o, run: answer(o) })), ...(q.cancellable ? [{ label: "Cancel", run: answer(null) }] : []), { label: "Send", run: () => send({ type: "answer", id: q.id, value }), primary: true }];
  }
  return (
    <motion.div ref={box} onKeyDown={arrows} initial={{ opacity: 0, y: 16, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 8 }}
      transition={{ type: "spring", stiffness: 420, damping: 32 }} className="bg-card mb-2 max-h-[45vh] overflow-auto rounded-xl border p-3 shadow-lg">
      <p className="mb-2 font-medium whitespace-pre-wrap">{title}</p>
      {code && <pre className="bg-deep mb-3 max-h-52 overflow-auto rounded-lg border px-3 py-2 font-mono text-xs whitespace-pre-wrap">{code}</pre>}
      {(q.kind === "approval" || q.kind === "write-approval") && (
        <Input className="mb-3" aria-label="Deny and say what to do instead" placeholder="Or say what to do instead, then press Enter"
          value={value} onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && value.trim() && send({ type: "answer", id: q.id, value: "n " + value.trim() })} />
      )}
      {field && <Input className="mb-3" type={q.mask ? "password" : "text"} value={value} onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && send({ type: "answer", id: q.id, value })} />}
      <div className={q.type === "pick" ? "flex flex-col gap-1.5" : "flex flex-wrap justify-end gap-1.5"}>
        {choices.map((choice, i) => <Button key={i} size="sm" variant={choice.primary ? "default" : "outline"} onClick={choice.run}>{choice.label}</Button>)}
      </div>
      {dismiss(q, send) && <p className="text-muted-foreground mt-2 text-right text-xs">Esc {q.kind === "approval" || q.kind === "write-approval" ? "denies" : "closes"}</p>}
    </motion.div>
  );
}

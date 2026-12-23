import { ArrowUp, ChevronsUpDown, Square, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Combobox } from "@/components/combobox";
import { Stepper } from "@/components/stepper";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { State, Suggestions } from "@/state";

const MODES: Record<string, [string, string]> = {
  edit: ["Edit files", "Changes files directly, asks before commands"],
  ask: ["Ask first", "Asks before every change and command"],
  plan: ["Plan only", "Reads and plans, changes nothing"],
  auto: ["Auto", "Changes files and runs commands without asking"],
};

/** How long typing has to stop before @ files are looked up. */
const PAUSE_MS = 250;

const EFFORTS: [string, string][] = [["low", "Low"], ["medium", "Medium"], ["high", "High"]];

type Props = { state: State; history: string[]; completion: { line: string } | null; suggestions?: Suggestions; send: (m: object) => void; command: (text: string) => void };

export function Composer({ state, history, completion, suggestions, send, command }: Props) {
  const [text, setText] = useState("");
  const [index, setIndex] = useState(0);
  const [caret, setCaret] = useState(0);
  const [hidden, setHidden] = useState(false);
  const recall = useRef<number | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [images, setImages] = useState<string[]>([]); // data: URLs of pasted images
  const typed = hidden ? null : text.match(/^\/(\S*)$/);
  // The @file mention the caret is at the end of, if any.
  const mentioning = !hidden && /(?:^|\s)@(?:"[^"\n]*|[^\s"]*)$/.test(text.slice(0, caret)) && /^(\s|$)/.test(text.slice(caret));
  const lookup = useRef(Math.max(100, Date.now()));
  // The lookup on screen, and the text and caret it was made for.
  const [asked, setAsked] = useState({ id: 0, text: "", caret: 0 });
  useEffect(() => {
    if (!mentioning) return;
    // Wait for a pause in typing; every further change starts the wait again.
    const wait = setTimeout(() => {
      const id = ++lookup.current;
      setAsked({ id, text, caret });
      setIndex(0);
      send({ type: "complete", id, line: text, cursor: caret });
    }, PAUSE_MS);
    return () => clearTimeout(wait);
  }, [text, caret, mentioning]);
  const matches: { label: string; detail: string; line: string; cursor: number }[] = typed
    ? (state.catalog?.commands.filter((c) => c.name.startsWith(typed[1]!)) ?? []).map((c) => ({ label: "/" + c.name, detail: c.description, line: "/" + c.name + " ", cursor: c.name.length + 2 }))
    : mentioning && suggestions?.id === asked.id && asked.text === text && asked.caret === caret
      ? (suggestions.result?.choices ?? []).map((c) => ({ ...c, detail: "" }))
      : [];
  const empty = !text.trim() && !images.length;
  const stop = state.busy && empty;
  // A follow-up may be folded into the running task, which cannot take files.
  const held = state.busy && images.length > 0;
  const onPaste = (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.files].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!files.length) return;
    e.preventDefault();
    for (const file of files) {
      const reader = new FileReader();
      reader.onload = () => setImages((all) => [...all, reader.result as string]);
      reader.readAsDataURL(file);
    }
  };
  const edit = (value: string, at = value.length) => { setText(value); setCaret(at); setIndex(0); setHidden(false); };
  const accept = (choice: { line: string; cursor: number }) => {
    edit(choice.line, choice.cursor);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(choice.cursor, choice.cursor);
    });
  };

  // Take focus back once a prompt card closes, but never steal it from one.
  useEffect(() => { if (!state.question) input.current?.focus(); }, [state.question === null]);
  // A starter or a completion: fill the box and leave the caret at its end, ready to send.
  useEffect(() => {
    if (!completion) return;
    edit(completion.line);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(completion.line.length, completion.line.length);
    });
  }, [completion]);

  const submit = () => {
    if (empty || held) return;
    // A command leaves the images for the next message.
    if (!text.startsWith("/")) {
      for (const url of images) {
        const [, type, data] = url.match(/^data:(.*?);base64,(.*)$/)!;
        send({ type: "request", id: 7, method: "pasteImage", params: { type, data } });
      }
      setImages([]);
    }
    const message = text.trim() ? text : "See the attached image.";
    send({ type: "submit", text: message });
    history.push(message);
    recall.current = null;
    edit("");
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const move = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    const pick = matches[index];
    if (e.key === "Escape" && matches.length) setHidden(true);
    else if (pick && move) setIndex((index + move + matches.length) % matches.length);
    else if (pick && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && pick.line.trimEnd() !== text.trimEnd()))) accept(pick);
    else if (e.key === "Tab" && e.shiftKey) send({ type: "cycleMode" });
    else if (e.key === "Tab" && text) send({ type: "complete", id: 2, line: text });
    else if (e.key === "Enter" && !e.shiftKey) submit();
    else if (move && (!text || text === history[recall.current ?? -1])) {
      const next = Math.max(0, (recall.current ?? history.length) + move);
      recall.current = next < history.length ? next : null;
      edit(history[next] ?? "");
    } else return;
    e.preventDefault();
  };
  const setMode = (mode: string) => send({ type: "request", id: 3, method: "setMode", params: { mode } });
  const models = state.catalog?.models ?? [];
  const model = state.catalog?.model ?? "";
  const effort = state.catalog?.effort ?? "medium";
  const setEffort = (id: string) => command("/effort " + id);

  return (
    <div className="relative">
      <AnimatePresence>
        {matches.length > 0 && (
          <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }} transition={{ duration: 0.12 }}
            className="bg-popover absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 overflow-auto rounded-xl border p-1 shadow-xl">
            {matches.map((c, i) => (
              <button key={c.label} ref={i === index ? (node) => node?.scrollIntoView({ block: "nearest" }) : undefined}
                className={cn("flex w-full gap-3 rounded-md px-2 py-1.5 text-left", i === index && "bg-accent")}
                onClick={() => accept(c)}>
                <span className="truncate">{c.label}</span><span className="text-muted-foreground truncate">{c.detail}</span>
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
      <div className="bg-card focus-within:border-ring/60 rounded-2xl border p-2 shadow-lg transition-colors">
        {images.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 px-2 pt-1 pb-2">
            {images.map((url, i) => (
              <div key={i} className="relative">
                <img src={url} alt={"Pasted image " + (i + 1)} className="h-16 max-w-40 rounded-md border object-cover" />
                <button title="Remove image" aria-label={"Remove pasted image " + (i + 1)} className="bg-popover absolute -top-1.5 -right-1.5 rounded-full border p-0.5"
                  onClick={() => setImages((all) => all.filter((_, at) => at !== i))}><X className="size-3" /></button>
              </div>
            ))}
            {held && <span className="text-muted-foreground text-xs">Images can be sent when this task finishes.</span>}
          </div>
        )}
        <Textarea onPaste={onPaste} ref={input} rows={1} value={text} placeholder={state.busy ? "Add a follow-up. It runs after this task." : "Describe a task, or type / for commands, @ for files"} aria-label="Message"
          className="max-h-52 min-h-10 resize-none border-0 bg-transparent px-2 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
          onChange={(e) => edit(e.target.value, e.target.selectionStart)} onSelect={(e) => setCaret(e.currentTarget.selectionStart)} onKeyDown={onKeyDown} />
        <div className="flex items-center gap-1.5">
          {/* Stepping never lands on Auto, which skips approvals. */}
          <Stepper ids={Object.keys(MODES).filter((id) => id !== "auto")} value={state.mode} onChange={setMode}>
          <Select value={state.mode} onValueChange={setMode}>
            <SelectTrigger size="sm" aria-label="Permission mode" title="Left and Right arrows switch mode"
              className="text-muted-foreground h-7 border-0 bg-transparent shadow-none dark:bg-transparent">
              <span>{MODES[state.mode]?.[0] ?? "Mode"}</span>
            </SelectTrigger>
            <SelectContent position="popper" side="top">
              {Object.entries(MODES).filter(([id]) => id !== "auto" || state.mode === "auto").map(([id, [label, detail]]) => (
                <SelectItem key={id} value={id}>
                  <span className="flex flex-col items-start"><span>{label}</span><span className="text-muted-foreground text-xs">{detail}</span></span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          </Stepper>
          <Combobox label="Model" value={model} disabled={state.busy} onChange={(id) => command("/model " + id)}
            options={model && !models.some((m) => m.id === model) ? [{ id: model, name: model }, ...models] : models}
            className="text-muted-foreground h-7 min-w-0 max-w-60">
            <span className="truncate">{models.find((m) => m.id === model)?.name ?? (model || "Model")}</span>
            <ChevronsUpDown className="size-3.5 shrink-0 opacity-50" />
          </Combobox>
          <Stepper ids={EFFORTS.map(([id]) => id)} value={effort} disabled={state.busy} onChange={setEffort}>
            <Select value={effort} disabled={state.busy} onValueChange={setEffort}>
              <SelectTrigger size="sm" aria-label="Effort" title="Effort" className="text-muted-foreground h-7 border-0 bg-transparent shadow-none dark:bg-transparent">
                <span>{EFFORTS.find(([id]) => id === effort)?.[1] ?? "Effort"}</span>
              </SelectTrigger>
              <SelectContent position="popper" side="top">
                {EFFORTS.map(([id, label]) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
              </SelectContent>
            </Select>
          </Stepper>
          <span className="flex-1" />
          {state.queued > 0 && <Badge variant="secondary">{state.queued} queued</Badge>}
          <Button size="icon" className="size-8 rounded-full" title={stop ? "Stop (Esc)" : "Send (Enter)"} disabled={!stop && (empty || held)}
            onClick={() => (stop ? send({ type: "interrupt" }) : submit())}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.span key={String(stop)} initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.5, opacity: 0 }} transition={{ duration: 0.1 }}>
                {stop ? <Square className="size-3 fill-current" /> : <ArrowUp />}
              </motion.span>
            </AnimatePresence>
          </Button>
        </div>
      </div>
    </div>
  );
}

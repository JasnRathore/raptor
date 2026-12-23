import { Check, ChevronRight, CircleAlert, FileText, LoaderCircle, FileDiff, Paperclip, Sparkles, SquareTerminal, Wrench } from "lucide-react";
import { motion } from "motion/react";
import { memo, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { fileName } from "@/bridge";
import { cn } from "@/lib/utils";
import type { Item, Row, SkillEntry } from "@/state";

export const diffColor = (line: string) =>
  line.startsWith("@@") ? "text-muted-foreground" : line.startsWith("+") ? "bg-add/10 text-add" : line.startsWith("-") ? "bg-destructive/10 text-destructive" : "";

export function DiffLines({ lines }: { lines: string[] }) {
  return <>{lines.map((line, i) => <div key={i} className={cn("min-w-fit px-3", diffColor(line))}>{line || " "}</div>)}</>;
}

export function Fold({ title, icon, failed, open, children }: { title: string; icon?: ReactNode; failed?: boolean; open?: boolean; children: ReactNode }) {
  return (
    <Collapsible defaultOpen={open}>
      <CollapsibleTrigger className={cn("group text-muted-foreground hover:text-foreground flex w-full items-center gap-2 py-1 text-left", failed && "text-destructive")}>
        {icon}
        <span className="truncate">{title}</span>
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="data-[state=open]:animate-in fade-in-0 slide-in-from-top-1">
        <div className="bg-deep my-1 max-h-80 overflow-auto rounded-lg border py-2 font-mono text-xs leading-relaxed">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

const Text = ({ text }: { text: string }) => <pre className="px-3 whitespace-pre-wrap">{text}</pre>;

function StepRow({ row }: { row: Row }) {
  if (row.kind === "script") return <Fold title="Script" icon={<SquareTerminal className="size-3.5" />}><Text text={row.code} /></Fold>;
  if (row.kind === "tool") {
    const icon = row.diff.length ? <FileDiff className="size-3.5" /> : row.ok ? <Wrench className="size-3.5" /> : <CircleAlert className="size-3.5" />;
    if (row.diff.length) return <Fold title={row.text} icon={icon} failed={!row.ok}><DiffLines lines={row.diff} /></Fold>;
    return <div className={cn("text-muted-foreground flex items-center gap-2 py-1", !row.ok && "text-destructive")}>{icon}<span className="truncate">{row.text}</span></div>;
  }
  if (!row.text) return null;
  return <Fold title={row.kind === "output" ? "Command output" : row.ok ? "Result" : "Script failed"} failed={!row.ok}><Text text={row.text} /></Fold>;
}

/** "Read 3 files, changed 1 file, ran 1 command", or the only tool's own description. */
function summarize(rows: Row[]) {
  const tools = rows.filter((row) => row.kind === "tool");
  if (tools.length === 0) return "Running a script";
  if (tools.length === 1) return tools[0]!.text;
  const count = (pattern: RegExp) => tools.filter((tool) => pattern.test(tool.text)).length;
  const parts = [
    [count(/^read /), "read", "file"],
    [count(/^(edit|write) /), "changed", "file"],
    [count(/^shell /), "ran", "command"],
    [count(/^(?!(read|edit|write|shell) )/), "did", "other step"],
  ] as const;
  const text = parts.filter(([n]) => n > 0).map(([n, verb, noun]) => `${verb} ${n} ${noun}${n > 1 ? "s" : ""}`).join(", ");
  return text[0]!.toUpperCase() + text.slice(1);
}

function Step({ rows, done }: { rows: Row[]; done: boolean }) {
  const failed = rows.some((row) => row.kind !== "script" && !row.ok);
  const [chosen, setChosen] = useState<boolean | null>(null);
  // Open while it runs or when something failed, unless the person chose otherwise.
  const open = chosen ?? (!done || failed);
  return (
    <Collapsible open={open} onOpenChange={setChosen} className="bg-card rounded-lg border">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-left">
        {!done ? <LoaderCircle className="text-brand size-3.5 shrink-0 animate-spin" />
          : failed ? <CircleAlert className="text-destructive size-3.5 shrink-0" />
          : <Check className="text-add size-3.5 shrink-0" />}
        <span className="min-w-0 flex-1 truncate">{summarize(rows)}{failed && <span className="text-destructive"> (something failed)</span>}</span>
        <ChevronRight className="text-muted-foreground size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t px-3 py-1">
        {rows.map((row, i) => <StepRow key={i} row={row} />)}
      </CollapsibleContent>
    </Collapsible>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="bg-deep group relative rounded-lg border">
      <Button variant="ghost" size="sm" className="absolute top-1 right-1 h-7 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        onClick={(e) => {
          const code = e.currentTarget.nextElementSibling?.textContent ?? "";
          void navigator.clipboard.writeText(code).then(() => setCopied(true));
        }}>
        {copied ? "Copied" : "Copy"}
      </Button>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">{children}</pre>
    </div>
  );
}

function Loaded({ project, skills, commands }: Extract<Item, { kind: "loaded" }>) {
  const chip = "bg-card flex items-center gap-1.5 rounded-full border px-2.5 py-1";
  return (
    <div className="text-muted-foreground flex flex-wrap gap-1.5 text-xs">
      {project && <span className={chip} title={project}><FileText className="size-3" />{project.replace(/ \(.*\)$/, "")}</span>}
      {skills > 0 && <span className={chip} title="Type /skills to browse them"><Sparkles className="size-3" />{skills} {skills === 1 ? "skill" : "skills"}</span>}
      {commands.length > 0 && <span className={chip} title={commands.map((name) => "/" + name).join("  ")}><SquareTerminal className="size-3" />{commands.length} {commands.length === 1 ? "command" : "commands"}</span>}
    </div>
  );
}

function Skills({ skills }: { skills: SkillEntry[] }) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const found = skills.filter((s) => (s.name + " " + s.description).toLowerCase().includes(needle)).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Collapsible defaultOpen className="bg-card rounded-lg border text-sm">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-left">
        <Sparkles className="text-brand size-3.5 shrink-0" />
        <span className="flex-1">Skills <span className="text-muted-foreground">{skills.length}</span></span>
        <ChevronRight className="text-muted-foreground size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t">
      <div className="px-3 pt-2">
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter" aria-label="Filter skills" className="h-7 text-xs" />
      </div>
      <div className="max-h-80 overflow-auto px-3 pb-2">
        {([["This project", true], ["Global", false]] as const).map(([title, project]) => {
          const group = found.filter((s) => s.project === project);
          return group.length > 0 && (
            <div key={title}>
              <div className="text-muted-foreground pt-2 pb-1 text-xs">{title}</div>
              {group.map((s) => (
                <div key={s.name} className="py-1" title={s.description}>
                  <div className="font-mono text-xs">/{s.name}</div>
                  <div className="text-muted-foreground truncate text-xs">{s.description}</div>
                </div>
              ))}
            </div>
          );
        })}
        {found.length === 0 && <div className="text-muted-foreground pt-2 text-xs">No skills match.</div>}
      </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Entry({ item }: { item: Item }) {
  switch (item.kind) {
    case "user":
      return (
        <div className="bg-muted mt-4 ml-auto flex w-fit max-w-[85%] flex-col items-end gap-1 rounded-2xl rounded-br-md px-3.5 py-2 text-sm">
          {item.attachments && item.attachments.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1">
              {item.attachments.map((path, i) => (
                <span key={i} title={path}
                  className="bg-background/70 text-muted-foreground flex max-w-56 items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs">
                  <Paperclip className="size-3 shrink-0" />
                  <span className="truncate">{fileName(path)}</span>
                </span>
              ))}
            </div>
          )}
          <div className="whitespace-pre-wrap">{item.text}</div>
        </div>
      );
    case "assistant":
      return (
        <div className="prose-chat">
          {/* Links and images stay inert so model output cannot navigate or load anything. */}
          <Markdown remarkPlugins={[remarkGfm]} components={{
            pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
            a: ({ children, href }) => <span className="text-brand" title={href}>{children}</span>,
            img: ({ alt }) => <span>{alt}</span>,
          }}>{item.text}</Markdown>
        </div>
      );
    case "note":
      return <div className={cn("text-muted-foreground text-xs whitespace-pre-wrap", item.level === "warning" && "text-warn", item.level === "error" && "text-destructive border-destructive/40 rounded-lg border px-3 py-2")}>{item.text}</div>;
    case "section":
      return <Fold title={item.title} open><Text text={item.body} /></Fold>;
    case "loaded":
      return <Loaded {...item} />;
    case "skills":
      return <Skills skills={item.skills} />;
    case "step":
      return <Step rows={item.rows} done={item.done} />;
  }
}

export const TimelineItem = memo(({ item }: { item: Item }) => (
  <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2, ease: "easeOut" }}>
    <Entry item={item} />
  </motion.div>
));

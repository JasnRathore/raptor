import { Check } from "lucide-react";
import { Popover } from "radix-ui";
import { useState, type ReactNode } from "react";
import { Stepper } from "@/components/stepper";
import { usageSummary } from "@/components/usage-meter";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command";
import type { Usage } from "@/bridge";
import { cn } from "@/lib/utils";

type Props = {
  label: string; value: string; options: { id: string; name: string; usage?: Usage | null }[]; onChange: (id: string) => void;
  disabled?: boolean; className?: string; wrapperClassName?: string; children: ReactNode;
  actions?: { label: string; icon: ReactNode; run: () => void }[];
};

/** A searchable picker. Left and Right on the closed trigger step through the options. */
export function Combobox({ label, value, options, onChange, disabled, className, wrapperClassName, children, actions }: Props) {
  const [open, setOpen] = useState(false);
  const pick = (run: () => void) => () => { setOpen(false); run(); };
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      {/* Only the trigger: arrows typed in the search field must stay with its caret. */}
      <Stepper ids={options.map((o) => o.id)} value={value} disabled={disabled} onChange={onChange} className={wrapperClassName}>
        <Popover.Trigger role="combobox" aria-expanded={open} aria-label={label} title={label} disabled={disabled}
          className={cn("hover:bg-accent focus-visible:ring-ring/50 flex h-8 items-center justify-center gap-1 rounded-md px-2 text-sm outline-none focus-visible:ring-3 disabled:opacity-50", className)}>
          {children}
        </Popover.Trigger>
      </Stepper>
      <Popover.Portal>
        <Popover.Content side="top" align="start" sideOffset={4} className="bg-popover z-50 w-64 overflow-hidden rounded-md border shadow-xl">
          <Command defaultValue={value}>
            <CommandInput placeholder={"Search " + label.toLowerCase() + "s…"} />
            <CommandList>
              <CommandEmpty>Nothing found.</CommandEmpty>
              <CommandGroup>
                {options.map((o) => {
                  const stats = usageSummary(o.usage);
                  return (
                    <CommandItem key={o.id} value={o.id} keywords={[o.name]} onSelect={pick(() => o.id !== value && onChange(o.id))}>
                      <span className="truncate">{o.name}</span>
                      {stats.length > 0 && (
                        <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
                          {stats.map((s) => (
                            <span key={s.short} className={cn(s.percent >= 90 && "text-destructive")}>{s.short} {s.percent}%</span>
                          ))}
                        </span>
                      )}
                      {o.id === value && <Check className={cn("size-4 shrink-0", stats.length === 0 && "ml-auto")} />}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </CommandList>
            {/* Outside the list, so a search never hides the actions. */}
            {actions && (
              <>
                <CommandSeparator alwaysRender />
                <CommandGroup forceMount>
                  {actions.map((a) => <CommandItem key={a.label} forceMount value={"action:" + a.label} onSelect={pick(a.run)}>{a.icon}{a.label}</CommandItem>)}
                </CommandGroup>
              </>
            )}
          </Command>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

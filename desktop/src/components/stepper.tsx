import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

type Props = { ids: string[]; value: string; onChange: (id: string) => void; disabled?: boolean; className?: string; children: ReactNode };

/** Left and Right switch the picker inside while it has focus. */
export function Stepper({ ids, value, onChange, disabled, className, children }: Props) {
  const off = disabled || !ids.some((id) => id !== value);
  const step = (by: number) => {
    const at = ids.indexOf(value);
    if (!off) onChange(ids[at < 0 ? 0 : (at + by + ids.length) % ids.length]!);
  };
  return (
    <div className={cn("flex min-w-0 items-center", className)}
      onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); step(e.key === "ArrowLeft" ? -1 : 1); } }}>
      {children}
    </div>
  );
}

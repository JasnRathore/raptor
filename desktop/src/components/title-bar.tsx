import { useEffect, useState } from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { tauri } from "@/bridge";

// The window has no native title bar: these sit in their own tile, notched into the
// top-right corner of whichever panel is rightmost (see .window-notch in index.css).
export function WindowControls() {
  const button = "text-muted-foreground hover:bg-accent grid size-7 place-items-center rounded-md";
  const current = () => tauri().window.getCurrentWindow();
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const check = () => void current().isMaximized().then(setMaximized);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);
  return (
    <div data-tauri-drag-region className="window-notch">
      <span className="notch-corner notch-top" />
      <span className="notch-corner notch-inner" />
      <span className="notch-floor" />
      <span className="notch-side" />
      <span className="notch-corner notch-end" />
      <div className="bg-background absolute top-0 right-0 flex h-9 w-[102px] items-center justify-center gap-0.5 rounded-[16px] border">
      <button className={button} aria-label="Minimize" onClick={() => void current().minimize()}><Minus className="size-3.5" /></button>
      <button className={button} aria-label={maximized ? "Restore" : "Maximize"} title={maximized ? "Restore" : "Maximize"} onClick={() => void current().toggleMaximize()}>
        {maximized ? <Copy className="size-3 -scale-x-100" /> : <Square className="size-3" />}
      </button>
      <button className={button + " hover:bg-[#c42b1c] hover:text-white"} aria-label="Close" onClick={() => void current().close()}><X className="size-3.5" /></button>
      </div>
    </div>
  );
}

/** The gap left of a right-hand panel: drag it, or focus it and press Left/Right, to set the panel's width. */
export function ResizeHandle({ width, resize, dragging }: { width: number; resize: (width: number) => void; dragging: (on: boolean) => void }) {
  return (
    <div role="separator" aria-orientation="vertical" aria-label="Resize review panel" aria-valuenow={Math.round(width)} tabIndex={0}
      className="group flex w-2 shrink-0 cursor-col-resize touch-none justify-center py-6 outline-none"
      onPointerDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); dragging(true); }}
      // The panel ends 8px short of the window's right edge.
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(window.innerWidth - e.clientX - 12); }}
      onLostPointerCapture={() => dragging(false)}
      onKeyDown={(e) => {
        const step = e.key === "ArrowLeft" ? 32 : e.key === "ArrowRight" ? -32 : 0;
        if (!step) return;
        e.preventDefault();
        resize(width + step);
      }}>
      <div className="group-hover:bg-border group-focus-visible:bg-ring group-active:bg-ring w-0.5 rounded-full" />
    </div>
  );
}

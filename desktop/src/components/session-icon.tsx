import { Avatar, Style } from "@dicebear/core";
import glass from "@dicebear/styles/glass.json";

const style = new Style(glass);
const cache = new Map<string, string>();

/** A still Glass avatar, always the same for the same session. Drawn locally, no network. */
export function SessionIcon({ id, className }: { id: string; className?: string }) {
  let src = cache.get(id);
  if (!src) {
    src = new Avatar(style, { seed: id, borderRadius: 30 }).toDataUri();
    cache.set(id, src);
  }
  return <img src={src} alt="" className={className} />;
}

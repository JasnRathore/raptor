import { Avatar, Style } from "@dicebear/core";
import gaze3d from "@dicebear/styles/gaze-3d.json";
import { folderKey } from "@/bridge";

const style = new Style(gaze3d);
const cache = new Map<string, string>();
/** Length of one Gaze 3D animation loop, in seconds. */
const CYCLE = 9.6;

/** Where in the loop an icon starts, so icons don't move in step. Negative: already under way. */
function startOffset(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619);
  return -((hash >>> 0) % (CYCLE * 10)) / 10;
}

/** An animated Gaze 3D avatar, always the same for the same folder. Drawn locally, no network.
 * Keeps moving when the OS has animation effects off, which would otherwise freeze it. */
export function ProjectIcon({ path, className }: { path: string; className?: string }) {
  const seed = folderKey(path);
  let src = cache.get(seed);
  if (!src) {
    src = new Avatar(style, {
      seed,
      animation: true,
      animationDelay: startOffset(seed),
      animationRespectReducedMotion: false,
    }).toDataUri();
    cache.set(seed, src);
  }
  return <img src={src} alt="" className={className} />;
}

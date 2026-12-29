import fs from "node:fs/promises";
import path from "node:path";

// Names in a folder, kept for a short time because it can be large.
function folder(directory) {
  let kept;
  return async () => {
    if (kept && Date.now() - kept.at < 20000) return kept.names;
    let names = null;
    try {
      names = new Set(
        (await fs.readdir(path.resolve(directory))).map((n) =>
          process.platform === "win32" ? n.toLowerCase() : n,
        ),
      );
    } catch {
      /* Reported to the page as an unreadable folder. */
    }
    kept = { at: Date.now(), names };
    return names;
  };
}
export const sapFolder = folder(process.env.ARTWORK_PATH || "uploads");
export const viewable = /\.(png|jpe?g|gif|webp|bmp|tiff?|pdf)$/i;

// Whether the artwork can be opened: ready, none, missing or plain.
export function artworkState(art, order, names) {
  if (!art)
    return /^\s*plain\s*$/i.test(order?.plain_or_printed || "")
      ? "plain"
      : "none";
  if (art.source !== "SAP") return "ready";
  const name = process.platform === "win32" ? art.name.toLowerCase() : art.name;
  return viewable.test(art.name) && (!names || names.has(name))
    ? "ready"
    : "missing";
}

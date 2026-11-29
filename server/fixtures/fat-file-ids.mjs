import path from "node:path";
import { createHash } from "node:crypto";

// Test model of FAT32 and exFAT file IDs on Windows. They are directory-entry
// offsets: an entry keeps its ID when renamed within its folder, but gets a new
// one when it moves to another folder. Windows CI measured this for the backup
// restore's folder moves on every attempt (diskpart VHDs, 2026-11-29).
//
// Folders under `root` (or every entry, with `files: true`) report an ID
// derived from the real file and its parent folder, so moving one to another
// folder changes its ID and renaming it within its folder keeps it. The IDs
// are the same in every process, so a crashed child and the restarted panel
// agree on them.
//
// A folder moved back may also land in a different directory entry than the
// one it left, e.g. when another entry took that slot. With `freshEntries`,
// each move this process sees gives a new ID, even back into a folder.
export function fatFileIds({ root, files = false, freshEntries = false }) {
  const base = path.resolve(root);
  const inside = (target) => {
    const relative = path.relative(base, path.resolve(String(target)));
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  const entries = new Map();
  const modeled = (ino, target) => {
    const parent = path.dirname(path.resolve(String(target)));
    let entry = entries.get(ino);
    if (!entry || entry.parent !== parent)
      entries.set(
        ino,
        (entry = { parent, generation: (entry?.generation ?? -1) + 1 }),
      );
    const key = freshEntries
      ? `${ino}:${parent}:${entry.generation}`
      : `${ino}:${parent}`;
    return (
      (1n << 40n) +
      BigInt(`0x${createHash("sha256").update(key).digest("hex").slice(0, 10)}`)
    );
  };
  return {
    // Wrap an lstat or stat function, forwarding its options.
    wrap:
      (stat) =>
      async (target, ...options) => {
        const value = await stat(target, ...options);
        if (!inside(target) || (!files && !value.isDirectory())) return value;
        const id = modeled((await stat(target, { bigint: true })).ino, target);
        value.ino = typeof value.ino === "bigint" ? id : Number(id);
        return value;
      },
  };
}

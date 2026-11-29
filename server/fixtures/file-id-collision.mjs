// Test model of a Windows identity collision. Two different files have 64-bit
// IDs above 2^53 that Node's default (Number) stats report as the same value,
// and the replacement has the original's creation time: NTFS and FAT give a
// file created under a just-removed name that name's creation time, and files
// created within one ~15.6 ms clock tick share it anyway. Windows CI hit both.
export const ORIGINAL_ID = 9007199254740992n;
export const REPLACEMENT_ID = ORIGINAL_ID + 1n;
export const CREATED_NS = 1730000000000000000n;

if (Number(ORIGINAL_ID) !== Number(REPLACEMENT_ID))
  throw new Error("The modeled file IDs must share a Number value.");

export function fileIdCollision() {
  const roles = new Map();
  const apply = (stat, real) => {
    const id = roles.get(real);
    if (id === undefined || !stat) return stat;
    if (typeof stat.ino === "bigint")
      Object.assign(stat, {
        ino: id,
        birthtimeNs: CREATED_NS,
        birthtimeMs: CREATED_NS / 1_000_000n,
      });
    else
      Object.assign(stat, {
        ino: Number(id),
        birthtimeMs: Number(CREATED_NS) / 1e6,
      });
    return stat;
  };
  return {
    // Register files by their real exact ID.
    original: (ino) => roles.set(ino, ORIGINAL_ID),
    replacement: (ino) => roles.set(ino, REPLACEMENT_ID),
    // Report any modeled ID for a file, e.g. a FAT ID that moves with a file.
    set: (ino, id) => roles.set(ino, id),
    // Wrap an lstat or stat function, forwarding its options. Files are
    // recognized by an exact lookup of their own, so the model also holds
    // where Number stats already round the real IDs (Windows).
    wrap:
      (stat) =>
      async (target, ...options) => {
        const value = await stat(target, ...options);
        return apply(value, (await stat(target, { bigint: true })).ino);
      },
    // Model the stats of an open file handle.
    wrapHandle(handle) {
      const stat = handle.stat.bind(handle);
      handle.stat = async (...options) =>
        apply(await stat(...options), (await stat({ bigint: true })).ino);
      return handle;
    },
  };
}

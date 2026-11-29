import { lstatSync, Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

// Exact file identity for checks that decide whether a path still holds the
// same file before deleting, displacing or trusting it.
//
// Windows file IDs are 64-bit. Node's default stats hold them in a Number,
// which rounds above 2^53 (nodejs/node#12115): NTFS IDs carry the MFT
// sequence number in their top 16 bits, and ReFS IDs are around 3.5e18, where
// most neighbouring files share a Number. Creation times tick at about
// 15.6 ms, and FAT and NTFS can give a file created under a just-removed name
// that name's creation time (name tunneling). A same-named replacement could
// then pass as the original. Request exact stats with EXACT and compare them
// here: device, file ID and birth time, all as bigints.
export const EXACT = Object.freeze({ bigint: true });

const NS_PER_SECOND = 1_000_000_000n;

// The millisecond value that Number stats report for the same time, so values
// written or compared by earlier versions still match.
export const msOf = (ns) =>
  Number(ns / NS_PER_SECOND) * 1000 + Number(ns % NS_PER_SECOND) / 1_000_000;
// The Date that Number stats give. A bigint stat's own Dates drop the
// sub-millisecond part instead of rounding it.
export const dateOf = (ns) => new Date(Math.round(msOf(ns)));

// Linux without statx (kernels before 4.11, older seccomp sandboxes, WSL 1)
// and some BSDs report ctime as the birth time, so it changes on every write,
// link or chmod. Every stat then shows equal birth and change times.
const probeCandidates = () => [
  "/proc/self",
  tmpdir(),
  process.execPath,
  () => process.cwd(),
  "/",
];
export function birthtimeTracksCtime({
  platform = process.platform,
  stat = (target) => lstatSync(target, EXACT),
  candidates = probeCandidates(),
} = {}) {
  if (platform === "win32" || platform === "darwin") return false;
  let checked = 0;
  for (const candidate of candidates) {
    let value;
    try {
      // A deleted working directory makes process.cwd() throw.
      value = stat(typeof candidate === "function" ? candidate() : candidate);
    } catch {
      continue;
    }
    if (value.birthtimeNs !== value.ctimeNs) return false;
    checked++;
  }
  return checked > 0;
}

// File systems without 64-bit file IDs report 0, and a file without a unique
// 64-bit ID reports 0xFFFFFFFFFFFFFFFF, which signed bigint stats show as -1
// (MS-FSCC 2.1.9). Every such file shares the value, so it never identifies.
const unique = (ino) => ino !== 0n && ino !== -1n;

const exactField = (value) =>
  typeof value === "bigint"
    ? value
    : typeof value === "string" && /^-?[0-9]{1,20}$/.test(value)
      ? BigInt(value)
      : undefined;
// Exact stats and identity records hold bigint (or decimal string) fields.
// Number stats never qualify, so their rounded IDs never establish identity.
function exactIdentity(value) {
  if (!value || typeof value !== "object") return null;
  const dev = exactField(value.dev),
    ino = exactField(value.ino),
    birthtimeNs = exactField(value.birthtimeNs);
  return dev === undefined || ino === undefined || birthtimeNs === undefined
    ? null
    : { dev, ino, birthtimeNs };
}

// A JSON-safe exact identity to persist in journals and records.
export function identityRecord(stat) {
  const identity = exactIdentity(stat);
  if (!identity)
    throw new TypeError("An exact (bigint) file stat is required.");
  return {
    dev: String(identity.dev),
    ino: String(identity.ino),
    birthtimeNs: String(identity.birthtimeNs),
  };
}

// Where birth times only mirror ctime, identity rests on the exact device and
// file ID alone. Exported for tests; the module's checks use the detected mode.
export function createIdentity({ ignoreBirthtime = false } = {}) {
  const sameFile = (actual, expected) => {
    const current = exactIdentity(actual),
      known = exactIdentity(expected);
    return Boolean(
      current &&
      known &&
      unique(current.ino) &&
      current.dev === known.dev &&
      current.ino === known.ino &&
      (ignoreBirthtime || current.birthtimeNs === known.birthtimeNs),
    );
  };
  return {
    // True only if `actual` and `expected` (exact stats or identity records)
    // are the same file.
    sameFile,
    // Like sameFile, but `record` may also have been written before identities
    // were exact ({ dev, ino, birthtimeMs } Numbers). Such a record matches as
    // it did then, so an operation interrupted before an update still recovers.
    matchesRecord(actual, record) {
      if (exactIdentity(record)) return sameFile(actual, record);
      const current = exactIdentity(actual);
      return Boolean(
        current &&
        unique(current.ino) &&
        record &&
        typeof record === "object" &&
        !(record instanceof Stats) &&
        typeof record.dev === "number" &&
        typeof record.ino === "number" &&
        typeof record.birthtimeMs === "number" &&
        Number(BigInt.asUintN(64, current.dev)) === record.dev &&
        Number(BigInt.asUintN(64, current.ino)) === record.ino &&
        (ignoreBirthtime || msOf(current.birthtimeNs) === record.birthtimeMs),
      );
    },
    // A string that two exact stats share only when sameFile() holds, for
    // stamps, digests and keys. A file without a unique ID gets a key nothing
    // else shares, so it never compares equal, even to itself.
    identityKey(stat) {
      const identity = exactIdentity(stat);
      if (!identity || !unique(identity.ino))
        return `unidentified:${randomUUID()}`;
      return `${identity.dev}:${identity.ino}:${ignoreBirthtime ? "" : identity.birthtimeNs}`;
    },
    // The same file with the same size and modification time (exact stats).
    unchangedFile: (actual, expected) =>
      sameFile(actual, expected) &&
      actual.size === expected.size &&
      actual.mtimeNs === expected.mtimeNs,
  };
}

export const { sameFile, matchesRecord, identityKey, unchangedFile } =
  createIdentity({ ignoreBirthtime: birthtimeTracksCtime() });

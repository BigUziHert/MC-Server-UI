import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  EXACT,
  birthtimeTracksCtime,
  createIdentity,
  dateOf,
  identityKey,
  identityRecord,
  matchesRecord,
  msOf,
  sameFile,
  unchangedFile,
} from "./file-identity.mjs";

async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mc-file-identity-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
// Exact stat fields with Windows-sized values the test file system cannot
// produce. 2^53 and 2^53 + 1 share a Number value.
const modeled = (fields = {}) => ({
  dev: 7n,
  ino: 9007199254740992n,
  birthtimeNs: 1730000000000000000n,
  ...fields,
});

test("exact stats identify the same file and never a replacement or Number stats", async (t) => {
  const root = await directory(t);
  const file = path.join(root, "level.dat");
  await fs.writeFile(file, "world");
  const before = await fs.lstat(file, EXACT);
  assert.equal(sameFile(await fs.lstat(file, EXACT), before), true);
  assert.equal(unchangedFile(await fs.lstat(file, EXACT), before), true);
  await fs.link(file, path.join(root, "link.dat"));
  assert.equal(
    sameFile(await fs.lstat(path.join(root, "link.dat"), EXACT), before),
    true,
  );
  await fs.writeFile(path.join(root, "other.dat"), "world");
  assert.equal(
    sameFile(await fs.lstat(path.join(root, "other.dat"), EXACT), before),
    false,
  );
  // Rounded Number IDs never establish identity, on either side.
  assert.equal(sameFile(await fs.lstat(file), before), false);
  assert.equal(sameFile(before, await fs.lstat(file)), false);
  await fs.appendFile(file, " progress");
  assert.equal(sameFile(await fs.lstat(file, EXACT), before), true);
  assert.equal(unchangedFile(await fs.lstat(file, EXACT), before), false);
});

test("IDs that round to the same Number or share a creation time stay distinct", () => {
  const original = modeled();
  const replacement = modeled({ ino: original.ino + 1n });
  assert.equal(Number(replacement.ino), Number(original.ino));
  assert.equal(sameFile(replacement, original), false);
  assert.notEqual(identityKey(replacement), identityKey(original));
  assert.equal(sameFile(modeled({ dev: 8n }), original), false);
  assert.equal(sameFile(modeled(), original), true);
  assert.equal(identityKey(modeled()), identityKey(original));
  // A reused file ID with a new creation time is another file, unless birth
  // times only mirror ctime on this system.
  const reused = modeled({ birthtimeNs: original.birthtimeNs + 1n });
  assert.equal(sameFile(reused, original), false);
  const changeTimeOnly = createIdentity({ ignoreBirthtime: true });
  assert.equal(changeTimeOnly.sameFile(reused, original), true);
  assert.equal(
    changeTimeOnly.identityKey(reused),
    changeTimeOnly.identityKey(original),
  );
  assert.equal(changeTimeOnly.sameFile(replacement, original), false);
});

test("file IDs that every file may share never establish identity", () => {
  // MS-FSCC 2.1.9: 0 without 64-bit file IDs, 0xFFFFFFFFFFFFFFFF (-1 in
  // signed bigint stats) for a file without a unique 64-bit ID.
  for (const ino of [0n, -1n]) {
    const stat = modeled({ ino });
    assert.equal(sameFile(stat, stat), false);
    assert.equal(sameFile(stat, identityRecord(stat)), false);
    assert.equal(matchesRecord(stat, identityRecord(stat)), false);
    assert.equal(
      matchesRecord(stat, {
        dev: 7,
        ino: Number(BigInt.asUintN(64, ino)),
        birthtimeMs: msOf(stat.birthtimeNs),
      }),
      false,
    );
    assert.notEqual(identityKey(stat), identityKey(stat));
    assert.equal(
      createIdentity({ ignoreBirthtime: true }).sameFile(stat, stat),
      false,
    );
  }
});

test("persisted identities survive JSON and earlier Number records still match", async (t) => {
  const root = await directory(t);
  const file = path.join(root, "backup.tar.gz.tmp");
  const other = path.join(root, "other");
  await fs.writeFile(file, "partial");
  await fs.writeFile(other, "partial");
  const stat = await fs.lstat(file, EXACT);
  const record = JSON.parse(JSON.stringify(identityRecord(stat)));
  assert.deepEqual(Object.keys(record).sort(), ["birthtimeNs", "dev", "ino"]);
  assert.equal(typeof record.ino, "string");
  assert.equal(sameFile(stat, record), true);
  assert.equal(matchesRecord(stat, record), true);
  assert.equal(matchesRecord(await fs.lstat(other, EXACT), record), false);
  const number = await fs.lstat(file);
  assert.throws(() => identityRecord(number), TypeError);

  // Journals from earlier versions hold Number values.
  const legacy = JSON.parse(
    JSON.stringify({
      dev: number.dev,
      ino: number.ino,
      birthtimeMs: number.birthtimeMs,
    }),
  );
  assert.equal(matchesRecord(stat, legacy), true);
  // Another file differs in its Number ID or creation time. (Real neighbours
  // could round together on Windows, which is why records are now exact.)
  assert.equal(
    matchesRecord({ ...stat, ino: stat.ino + (1n << 20n) }, legacy),
    false,
  );
  assert.equal(
    matchesRecord(
      { ...stat, birthtimeNs: stat.birthtimeNs + 1_000_000n },
      legacy,
    ),
    birthtimeTracksCtime(),
  );
  assert.equal(sameFile(stat, legacy), false);
  // A live Number stat is never taken for such a record.
  assert.equal(matchesRecord(stat, number), false);
  // Earlier versions compared Number values, which rounded. Their records
  // still match as they did then; IDs at or above 2^63 compare unsigned.
  assert.equal(
    matchesRecord(modeled({ ino: 9007199254740993n }), {
      dev: 7,
      ino: 9007199254740992,
      birthtimeMs: 1730000000000,
    }),
    true,
  );
  assert.equal(
    matchesRecord(modeled({ ino: -2n }), {
      dev: 7,
      ino: Number(2n ** 64n - 2n),
      birthtimeMs: 1730000000000,
    }),
    true,
  );
});

test("times match those that Number stats give", async (t) => {
  const root = await directory(t);
  const file = path.join(root, "level.dat");
  await fs.writeFile(file, "world");
  for (const seconds of [1730000000.1237, 1730000000.4999, 1730000000.5]) {
    await fs.utimes(file, seconds, seconds);
    const exact = await fs.lstat(file, EXACT),
      number = await fs.lstat(file);
    for (const field of ["atime", "mtime", "ctime", "birthtime"]) {
      assert.equal(msOf(exact[`${field}Ns`]), number[`${field}Ms`]);
      assert.equal(
        dateOf(exact[`${field}Ns`]).getTime(),
        number[field].getTime(),
      );
    }
  }
  assert.equal(msOf(1730000000123700000n), 1730000000123.7);
  assert.equal(dateOf(1730000000123700000n).getTime(), 1730000000124);
});

test("birth times that only mirror ctime are detected without writing files", () => {
  const stats = (...values) => {
    const queue = [...values];
    return () => {
      const value = queue.shift();
      if (value instanceof Error) throw value;
      return value;
    };
  };
  const mirrored = { birthtimeNs: 5n, ctimeNs: 5n };
  const real = { birthtimeNs: 4n, ctimeNs: 5n };
  const missing = Object.assign(new Error("absent"), { code: "ENOENT" });
  const detect = (platform, ...values) =>
    birthtimeTracksCtime({
      platform,
      stat: stats(...values),
      candidates: values.map((_, index) => `/candidate-${index}`),
    });
  assert.equal(detect("linux", mirrored, mirrored), true);
  assert.equal(detect("linux", missing, mirrored), true);
  assert.equal(detect("linux", mirrored, real), false);
  assert.equal(detect("linux", missing, missing), false);
  assert.equal(detect("openbsd", mirrored), true);
  // A candidate that cannot be resolved, such as a deleted working directory.
  assert.equal(
    birthtimeTracksCtime({
      platform: "linux",
      stat: () => mirrored,
      candidates: [
        () => {
          throw Object.assign(new Error("deleted"), { code: "ENOENT" });
        },
        "/kept",
      ],
    }),
    true,
  );
  assert.equal(detect("win32", mirrored), false);
  assert.equal(detect("darwin", mirrored), false);
  // The module's checks follow what this system reports.
  assert.equal(
    sameFile(modeled({ birthtimeNs: 1n }), modeled()),
    birthtimeTracksCtime(),
  );
});

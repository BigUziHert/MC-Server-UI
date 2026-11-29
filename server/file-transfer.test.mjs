import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  copyServerFiles,
  uploadServerFiles,
  MAX_UPLOAD_FILES_PER_BATCH,
} from "./file-transfer.mjs";
import { createFleet, safePath } from "./index.mjs";
import { ORIGINAL_ID, fileIdCollision } from "./fixtures/file-id-collision.mjs";

const json = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
const deferred = () => {
  let resolve;
  return {
    promise: new Promise((done) => {
      resolve = done;
    }),
    resolve,
  };
};
const missing = (target) => assert.rejects(fs.stat(target), { code: "ENOENT" });
const execFileAsync = promisify(execFile);
async function fixture(t) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "mc-transfer-test-")),
  );
  const sourceDir = path.join(root, "source"),
    serverDir = path.join(root, "target");
  await fs.mkdir(sourceDir);
  await fs.mkdir(serverDir);
  t.after(async () => {
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("mc-transfer-test-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    root,
    sourceDir,
    serverDir,
    copy: (options = {}) =>
      copyServerFiles({ sourceDir, serverDir, safePath, ...options }),
  };
}

test("same-volume uploads publish without copying file bytes and survive temporary cleanup", async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.root, "temporary-upload");
  const bytes = Buffer.alloc(1024 * 1024, 47);
  await fs.writeFile(temporary, bytes);
  const result = await uploadServerFiles({
    serverDir: f.serverDir,
    files: [{ path: temporary, originalname: "mod.jar" }],
    safePath,
    fileSystem: {
      ...fs,
      copyFile: () =>
        assert.fail("Same-volume uploads must not rewrite the payload."),
    },
  });
  assert.equal(result.uploaded, 1);
  const published = path.join(f.serverDir, "mod.jar");
  assert.equal((await fs.stat(published)).ino, (await fs.stat(temporary)).ino);
  await fs.unlink(temporary);
  assert.deepEqual(await fs.readFile(published), bytes);
});

test("uploads fall back to exclusive copies across volumes and never fall back on conflicts", async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.root, "temporary-upload");
  await fs.writeFile(temporary, "exact payload");
  let copies = 0;
  const options = {
    serverDir: f.serverDir,
    files: [{ path: temporary, originalname: "mod.jar" }],
    safePath,
    fileSystem: {
      ...fs,
      link: async () => {
        throw Object.assign(new Error("Other volume"), { code: "EXDEV" });
      },
      copyFile: async (...args) => {
        copies++;
        assert.equal(args[2], 1, "The copy fallback must remain exclusive.");
        await fs.copyFile(...args);
      },
    },
  };
  await uploadServerFiles(options);
  assert.equal(copies, 1);
  assert.equal(
    await fs.readFile(path.join(f.serverDir, "mod.jar"), "utf8"),
    "exact payload",
  );
  await assert.rejects(
    uploadServerFiles({
      ...options,
      files: [{ path: temporary, originalname: "raced.jar" }],
      fileSystem: {
        ...options.fileSystem,
        link: async (_source, target) => {
          await fs.writeFile(target, "existing destination");
          throw Object.assign(new Error("Destination appeared"), {
            code: "EEXIST",
          });
        },
      },
    }),
    { code: "EEXIST" },
  );
  assert.equal(copies, 1);
  assert.equal(
    await fs.readFile(path.join(f.serverDir, "raced.jar"), "utf8"),
    "existing destination",
  );
});

test("advertised upload capacity accepts a complete 100-file batch", async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.root, "temporary-upload");
  await fs.writeFile(temporary, "payload");
  const names = Array.from(
    { length: MAX_UPLOAD_FILES_PER_BATCH },
    (_, index) => `${index}.jar`,
  );
  const result = await uploadServerFiles({
    serverDir: f.serverDir,
    files: names.map((originalname) => ({ path: temporary, originalname })),
    fields: {
      paths: JSON.stringify(names),
      modified: JSON.stringify(names.map(() => 1234567890000)),
    },
    safePath,
  });
  assert.equal(result.uploaded, 100);
  assert.equal((await fs.readdir(f.serverDir)).length, 100);
});

test("upload retries skip only unchanged bytes and preserve the existing file's modification time", async (t) => {
  const f = await fixture(t);
  const incoming = path.join(f.root, "incoming.jar");
  const installed = path.join(f.serverDir, "existing.jar");
  const originalTime = new Date("2022-01-01T00:00:00Z");
  await fs.writeFile(incoming, "original bytes");
  await fs.writeFile(installed, "original bytes");
  await fs.utimes(installed, originalTime, originalTime);
  const options = {
    serverDir: f.serverDir,
    files: ["new.jar", "existing.jar"].map((originalname) => ({
      originalname,
      path: incoming,
    })),
    fields: {
      skipIdentical: "true",
      modified: JSON.stringify([Date.now(), Date.now()]),
    },
    safePath,
  };
  const uploaded = [];
  const result = await uploadServerFiles({
    ...options,
    onUploaded: (relative) => uploaded.push(relative),
  });
  assert.deepEqual(result, {
    uploaded: 1,
    directories: 0,
    skippedPaths: ["existing.jar"],
  });
  assert.deepEqual(uploaded, ["new.jar"]);
  assert.equal((await fs.stat(installed)).mtimeMs, originalTime.getTime());

  // Same size, same destination, different bytes. The conflict must still be
  // detected before publishing any of the other files in this batch.
  await fs.writeFile(installed, "modified bytes");
  await assert.rejects(
    uploadServerFiles({
      ...options,
      files: [
        { originalname: "another.jar", path: incoming },
        options.files[1],
      ],
    }),
    { status: 409 },
  );
  await missing(path.join(f.serverDir, "another.jar"));
  assert.equal(await fs.readFile(installed, "utf8"), "modified bytes");
});

test("an identical file created between upload preflight and exclusive publish can be skipped", async (t) => {
  const f = await fixture(t);
  const incoming = path.join(f.root, "incoming.jar");
  await fs.writeFile(incoming, "mod bytes");
  const result = await uploadServerFiles({
    serverDir: f.serverDir,
    files: [{ path: incoming, originalname: "race.jar" }],
    fields: { skipIdentical: "true" },
    safePath,
    fileSystem: {
      ...fs,
      link: async (source, destination) => {
        await fs.writeFile(destination, "mod bytes", { flag: "wx" });
        await fs.link(source, destination);
      },
    },
    onUploaded: () =>
      assert.fail("A skipped file must not be audited as uploaded."),
  });
  assert.deepEqual(result, {
    uploaded: 0,
    directories: 0,
    skippedPaths: ["race.jar"],
  });
  assert.equal(
    await fs.readFile(path.join(f.serverDir, "race.jar"), "utf8"),
    "mod bytes",
  );
});

test("upload publication is bounded and drains started files before returning partial failure", async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.root, "temporary-upload");
  await fs.writeFile(temporary, "payload");
  const blocked = deferred(),
    failureReady = deferred(),
    release = deferred();
  const attempts = [],
    uploaded = [];
  let settled = false;
  const work = uploadServerFiles({
    serverDir: f.serverDir,
    files: Array.from({ length: 20 }, (_, index) => ({
      path: temporary,
      originalname: `${index}.jar`,
    })),
    safePath,
    onUploaded: (relative) => uploaded.push(relative),
    fileSystem: {
      ...fs,
      link: async (source, destination) => {
        attempts.push(destination);
        if (path.basename(destination) === "0.jar") {
          await blocked.promise;
          failureReady.resolve();
          throw Object.assign(new Error("Drive is full"), { code: "ENOSPC" });
        }
        blocked.resolve();
        await release.promise;
        await fs.link(source, destination);
      },
    },
  }).finally(() => {
    settled = true;
  });
  const rejected = assert.rejects(work, { code: "ENOSPC" });
  try {
    await failureReady.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      settled,
      false,
      "Do not clean temporary files while publications are in flight.",
    );
  } finally {
    release.resolve();
  }
  await rejected;
  assert.equal(
    attempts.length,
    8,
    "Stop scheduling after failure and bound filesystem work.",
  );
  assert.equal(uploaded.length, 7);
  assert.ok(uploaded.every((relative) => relative !== "0.jar"));
  assert.equal((await fs.readdir(f.serverDir)).length, 7);
});

test("native copy preserves nested files, empty folders, source bytes and modification times", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.sourceDir, "mods", "empty"), { recursive: true });
  const source = path.join(f.sourceDir, "mods", "test.jar");
  await fs.writeFile(source, Buffer.alloc(2_100_000, 71), { mode: 0o755 });
  await fs.utimes(source, new Date("2021-01-02Z"), new Date("2021-01-02Z"));
  const before = await fs.stat(source),
    events = [];
  const result = await f.copy({
    paths: ["mods", "mods/test.jar"],
    onProgress: (event) => {
      events.push(event);
      throw new Error("observer failure");
    },
  });
  assert.deepEqual(result, {
    copiedFiles: 1,
    copiedDirectories: 2,
    paths: ["mods"],
  });
  const target = path.join(f.serverDir, "mods", "test.jar");
  assert.deepEqual(await fs.readFile(target), await fs.readFile(source));
  const copied = await fs.stat(target);
  assert.equal(copied.mode & 0o777, before.mode & 0o777);
  assert.ok(Math.abs(copied.mtimeMs - before.mtimeMs) < 2);
  assert.ok(
    (await fs.stat(path.join(f.serverDir, "mods", "empty"))).isDirectory(),
  );
  assert.ok(
    events.some(
      (event) =>
        event.phase === "copying" &&
        event.bytesProcessed > 0 &&
        event.bytesProcessed < before.size,
    ),
  );
});

test("pasting into AutoModpack copies missing files and skips identical files on repeated paste", async (t) => {
  const f = await fixture(t);
  const destinationPath = "automodpack/host-modpack/main/mods";
  const destination = path.join(f.sourceDir, destinationPath);
  await fs.mkdir(destination, { recursive: true });
  const names = ["already-a.jar", "already-b.jar", "new.jar"];
  for (const name of names)
    await fs.writeFile(path.join(f.sourceDir, name), name);
  const timestamp = new Date("2020-01-02T00:00:00Z");
  for (const name of names.slice(0, 2)) {
    const existing = path.join(destination, name);
    await fs.writeFile(existing, name);
    await fs.utimes(existing, timestamp, timestamp);
  }
  const options = { serverDir: f.sourceDir, destinationPath, paths: names };
  const events = [];
  assert.deepEqual(
    await f.copy({ ...options, onProgress: (event) => events.push(event) }),
    {
      copiedFiles: 1,
      copiedDirectories: 0,
      skippedFiles: 2,
      paths: [destinationPath + "/new.jar"],
    },
  );
  assert.equal(events.at(-1).filesProcessed, 3);
  assert.equal(events.at(-1).bytesProcessed, events.at(-1).totalBytes);
  assert.deepEqual(await f.copy(options), {
    copiedFiles: 0,
    copiedDirectories: 0,
    skippedFiles: 3,
    paths: [],
  });
  for (const name of names.slice(0, 2))
    assert.equal(
      (await fs.stat(path.join(destination, name))).mtimeMs,
      timestamp.getTime(),
    );
});

test("copy merges matching folder trees and checks every nested conflict before publishing", async (t) => {
  const f = await fixture(t);
  for (const directory of [f.sourceDir, f.serverDir]) {
    await fs.mkdir(path.join(directory, "packs/sub"), { recursive: true });
    await fs.writeFile(path.join(directory, "packs/sub/old.zip"), "AA");
  }
  const oldTarget = path.join(f.serverDir, "packs/sub/old.zip");
  const newTarget = path.join(f.serverDir, "packs/new.zip");
  await fs.writeFile(path.join(f.sourceDir, "packs/new.zip"), "new");
  await fs.writeFile(oldTarget, "BB");
  await assert.rejects(f.copy({ paths: ["packs"] }), { status: 409 });
  await missing(newTarget);
  assert.equal(await fs.readFile(oldTarget, "utf8"), "BB");
  await fs.writeFile(oldTarget, "AA");
  await fs.writeFile(path.join(f.serverDir, "packs/extra.zip"), "kept");
  const dirTimestamp = new Date("2021-01-02T00:00:00Z");
  const existingSub = path.join(f.serverDir, "packs/sub");
  await fs.utimes(existingSub, dirTimestamp, dirTimestamp);
  assert.deepEqual(await f.copy({ paths: ["packs"] }), {
    copiedFiles: 1,
    copiedDirectories: 0,
    skippedFiles: 1,
    paths: ["packs"],
  });
  assert.equal((await fs.stat(existingSub)).mtimeMs, dirTimestamp.getTime());
  assert.equal(
    await fs.readFile(path.join(f.serverDir, "packs/extra.zip"), "utf8"),
    "kept",
  );
});

test("copying a file back into its current folder counts as an identical skip", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.sourceDir, "same.zip"), "zip bytes");
  const options = { serverDir: f.sourceDir, paths: ["same.zip"] };
  assert.deepEqual(await f.copy(options), {
    copiedFiles: 0,
    copiedDirectories: 0,
    skippedFiles: 1,
    paths: [],
  });
  await assert.rejects(f.copy({ ...options, mode: "move" }), /itself/);
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "same.zip"), "utf8"),
    "zip bytes",
  );
});

test("concurrent identical publication counts as skipped, changed preflight bytes still conflict", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.sourceDir, "copy.bin"), "source");
  const out = path.join(f.serverDir, "copy.bin");
  let bytes = "source";
  const options = {
    paths: ["copy.bin"],
    fileSystem: {
      ...fs,
      open: async (target, flags, ...args) => {
        if (target === out && flags === "wx") await fs.writeFile(out, bytes);
        return fs.open(target, flags, ...args);
      },
    },
  };
  assert.equal((await f.copy(options)).skippedFiles, 1);
  bytes = "edited";
  await assert.rejects(f.copy(options), { status: 409 });
  assert.equal(await fs.readFile(out, "utf8"), bytes);
});

test("same-server cut preserves nested contents, empty folders and file identity", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.sourceDir, "pack", "empty"), { recursive: true });
  await fs.mkdir(path.join(f.sourceDir, "destination"));
  const original = path.join(f.sourceDir, "pack", "mod.jar");
  await fs.writeFile(original, "exact mod bytes");
  await fs.utimes(original, new Date("2021-01-02Z"), new Date("2021-01-02Z"));
  const before = await fs.stat(original);
  const result = await f.copy({
    serverDir: f.sourceDir,
    mode: "move",
    destinationPath: "destination",
    paths: ["pack", "pack/mod.jar"],
  });
  assert.deepEqual(result, {
    mode: "move",
    copiedFiles: 1,
    copiedDirectories: 2,
    paths: ["destination/pack"],
  });
  await missing(path.join(f.sourceDir, "pack"));
  const moved = path.join(f.sourceDir, "destination", "pack", "mod.jar");
  assert.equal(await fs.readFile(moved, "utf8"), "exact mod bytes");
  assert.equal((await fs.stat(moved)).ino, before.ino);
  assert.equal((await fs.stat(moved)).mtimeMs, before.mtimeMs);
  assert.deepEqual(
    await fs.readdir(path.join(f.sourceDir, "destination", "pack", "empty")),
    [],
  );
});

test("cut rejects cross-server, cross-drive, self and conflicting destinations before mutations", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.sourceDir, "destination"));
  await fs.writeFile(path.join(f.sourceDir, "proof.txt"), "source");
  const options = {
    serverDir: f.sourceDir,
    mode: "move",
    paths: ["proof.txt"],
    destinationPath: "destination",
  };
  await assert.rejects(
    f.copy({ ...options, serverDir: f.serverDir, destinationPath: "" }),
    /same server/,
  );
  await assert.rejects(f.copy({ ...options, destinationPath: "" }), /itself/);
  await assert.rejects(
    f.copy({
      ...options,
      fileSystem: {
        ...fs,
        lstat: async (target, options) => {
          const stat = await fs.lstat(target, options);
          if (target === path.join(f.sourceDir, "proof.txt")) stat.dev += 1n;
          return stat;
        },
      },
    }),
    /across drives/,
  );
  await fs.writeFile(
    path.join(f.sourceDir, "destination", "proof.txt"),
    "existing",
  );
  await assert.rejects(f.copy(options), /already exists/);
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "proof.txt"), "utf8"),
    "source",
  );
  assert.equal(
    await fs.readFile(
      path.join(f.sourceDir, "destination", "proof.txt"),
      "utf8",
    ),
    "existing",
  );
});

test("cut publication failure or revoked permission never removes a source", async (t) => {
  for (const reason of ["link", "access", "changed"]) {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.sourceDir, "destination"));
    for (const name of ["a.txt", "b.txt"])
      await fs.writeFile(path.join(f.sourceDir, name), name);
    let linked = 0;
    await assert.rejects(
      f.copy({
        serverDir: f.sourceDir,
        mode: "move",
        paths: ["a.txt", "b.txt"],
        destinationPath: "destination",
        assertAccess: async () => {
          if (reason === "access" && linked)
            throw Object.assign(new Error("revoked"), { status: 403 });
        },
        fileSystem: {
          ...fs,
          link: async (from, to) => {
            if (reason === "link" && linked)
              throw Object.assign(new Error("unsupported"), { code: "EXDEV" });
            await fs.link(from, to);
            linked++;
            if (reason === "changed") await fs.appendFile(from, " changed");
          },
        },
      }),
    );
    assert.match(
      await fs.readFile(path.join(f.sourceDir, "a.txt"), "utf8"),
      /^a.txt/,
    );
    assert.equal(
      await fs.readFile(path.join(f.sourceDir, "b.txt"), "utf8"),
      reason === "changed" ? "b.txt changed" : "b.txt",
    );
    assert.deepEqual(
      await fs.readdir(path.join(f.sourceDir, "destination")),
      [],
    );
  }
});

test("cut never overwrites a destination created after preflight", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.sourceDir, "destination"));
  await fs.writeFile(path.join(f.sourceDir, "proof.txt"), "source");
  await assert.rejects(
    f.copy({
      serverDir: f.sourceDir,
      mode: "move",
      paths: ["proof.txt"],
      destinationPath: "destination",
      fileSystem: {
        ...fs,
        link: async (from, to) => {
          await fs.writeFile(to, "appeared");
          await fs.link(from, to);
        },
      },
    }),
    { code: "EEXIST" },
  );
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "proof.txt"), "utf8"),
    "source",
  );
  assert.equal(
    await fs.readFile(
      path.join(f.sourceDir, "destination", "proof.txt"),
      "utf8",
    ),
    "appeared",
  );
});

test("partial cut failure retains completed moves and leaves no alias for unremoved sources", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.sourceDir, "destination"));
  for (const name of ["a.txt", "b.txt"])
    await fs.writeFile(path.join(f.sourceDir, name), name);
  await assert.rejects(
    f.copy({
      serverDir: f.sourceDir,
      mode: "move",
      paths: ["a.txt", "b.txt"],
      destinationPath: "destination",
      fileSystem: {
        ...fs,
        rename: async (from, to) => {
          if (from === path.join(f.sourceDir, "a.txt"))
            throw new Error("device failure");
          await fs.rename(from, to);
        },
      },
    }),
    (cause) => {
      assert.equal(cause.transferResult.copiedFiles, 1);
      assert.equal(cause.transferResult.mode, "move");
      return true;
    },
  );
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "a.txt"), "utf8"),
    "a.txt",
  );
  await missing(path.join(f.sourceDir, "b.txt"));
  await missing(path.join(f.sourceDir, "destination", "a.txt"));
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "destination", "b.txt"), "utf8"),
    "b.txt",
  );
});

test("failed cut retains its published original if the source is replaced externally", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.sourceDir, "destination"));
  await fs.writeFile(path.join(f.sourceDir, "proof.txt"), "original");
  await assert.rejects(
    f.copy({
      serverDir: f.sourceDir,
      mode: "move",
      paths: ["proof.txt"],
      destinationPath: "destination",
      fileSystem: {
        ...fs,
        link: async (from, to) => {
          await fs.link(from, to);
          await fs.unlink(from);
          await fs.writeFile(from, "replacement");
        },
      },
    }),
    /source item changed/,
  );
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "proof.txt"), "utf8"),
    "replacement",
  );
  assert.equal(
    await fs.readFile(
      path.join(f.sourceDir, "destination", "proof.txt"),
      "utf8",
    ),
    "original",
  );
});

test("cut preserves a replacement inserted after final source verification", async (t) => {
  for (const conflictingRestore of [false, true]) {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.sourceDir, "destination"));
    const original = path.join(f.sourceDir, "proof.txt");
    const destination = path.join(f.sourceDir, "destination", "proof.txt");
    await fs.writeFile(original, "original");
    let targetChecks = 0;
    let retained;
    await assert.rejects(
      f.copy({
        serverDir: f.sourceDir,
        mode: "move",
        paths: ["proof.txt"],
        destinationPath: "destination",
        fileSystem: {
          ...fs,
          lstat: async (target, options) => {
            const stat = await fs.lstat(target, options);
            if (target === destination && ++targetChecks === 3) {
              // Publication and the whole-selection check have completed.
              // The source was just verified, but its path is still mutable.
              await fs.unlink(original);
              await fs.writeFile(original, "replacement");
            }
            return stat;
          },
          rename: async (from, to) => {
            await fs.rename(from, to);
            if (from === original && conflictingRestore) {
              retained = to;
              await fs.writeFile(original, "newer replacement");
            }
          },
        },
      }),
      conflictingRestore ? /Source data was retained/ : /source item changed/,
    );
    assert.equal(await fs.readFile(destination, "utf8"), "original");
    assert.equal(
      await fs.readFile(original, "utf8"),
      conflictingRestore ? "newer replacement" : "replacement",
    );
    if (conflictingRestore)
      assert.equal(await fs.readFile(retained, "utf8"), "replacement");
    else
      assert.equal(
        (await fs.readdir(f.sourceDir)).some((name) =>
          name.startsWith(".mc-panel-move-"),
        ),
        false,
      );
  }
});

test("cut rollback preserves destination replacements and reports retained recovery paths", async (t) => {
  for (const conflictingRestore of [false, true]) {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.sourceDir, "destination"));
    for (const name of ["a.txt", "b.txt"])
      await fs.writeFile(path.join(f.sourceDir, name), name);
    const destination = path.join(f.sourceDir, "destination", "a.txt");
    let targetChecks = 0;
    let retained;
    await assert.rejects(
      f.copy({
        serverDir: f.sourceDir,
        mode: "move",
        paths: ["a.txt", "b.txt"],
        destinationPath: "destination",
        fileSystem: {
          ...fs,
          link: async (from, to) => {
            if (from === path.join(f.sourceDir, "b.txt"))
              throw new Error("publication failed");
            await fs.link(from, to);
          },
          lstat: async (target, options) => {
            const stat = await fs.lstat(target, options);
            if (target === destination && ++targetChecks === 2) {
              await fs.unlink(destination);
              await fs.writeFile(destination, "replacement destination");
            }
            return stat;
          },
          rename: async (from, to) => {
            await fs.rename(from, to);
            if (from === destination && conflictingRestore) {
              retained = to;
              await fs.writeFile(destination, "newer destination");
            }
          },
        },
      }),
      conflictingRestore
        ? /Destination data was retained/
        : /publication failed/,
    );
    assert.equal(
      await fs.readFile(destination, "utf8"),
      conflictingRestore ? "newer destination" : "replacement destination",
    );
    for (const name of ["a.txt", "b.txt"])
      assert.equal(
        await fs.readFile(path.join(f.sourceDir, name), "utf8"),
        name,
      );
    if (conflictingRestore)
      assert.equal(
        await fs.readFile(retained, "utf8"),
        "replacement destination",
      );
  }
});

test("cut rollback keeps a replacement whose file ID rounds to the link's Number ID with a retained creation time", async (t) => {
  // NTFS gives a file created under a just-removed name that name's creation
  // time, and file IDs above 2^53 round to the same Number. Windows CI hit
  // both: the rollback took the replacement for its own link and deleted it.
  const linkId = 9007199254740992n,
    replacementId = linkId + 1n;
  assert.equal(Number(linkId), Number(replacementId));
  const creationNs = 1730000000000000000n;
  for (const conflictingRestore of [false, true]) {
    const f = await fixture(t);
    await fs.mkdir(path.join(f.sourceDir, "destination"));
    for (const name of ["a.txt", "b.txt"])
      await fs.writeFile(path.join(f.sourceDir, name), name);
    const moved = (
      await fs.lstat(path.join(f.sourceDir, "a.txt"), { bigint: true })
    ).ino;
    const destination = path.join(f.sourceDir, "destination", "a.txt");
    let replacement;
    let targetChecks = 0;
    let retained;
    // Report the moved file and its replacement with those Windows values.
    // Files are recognized by an exact lookup of their own, so the model also
    // holds where Number stats already round the real IDs.
    const modeled = (stat, real) => {
      const id =
        real === moved
          ? linkId
          : real === replacement
            ? replacementId
            : undefined;
      if (id === undefined) return stat;
      if (typeof stat.ino === "bigint") {
        stat.ino = id;
        stat.birthtimeNs = creationNs;
        stat.birthtimeMs = creationNs / 1000000n;
      } else {
        stat.ino = Number(id);
        stat.birthtimeMs = Number(creationNs) / 1000000;
      }
      return stat;
    };
    await assert.rejects(
      f.copy({
        serverDir: f.sourceDir,
        mode: "move",
        paths: ["a.txt", "b.txt"],
        destinationPath: "destination",
        fileSystem: {
          ...fs,
          link: async (from, to) => {
            if (from === path.join(f.sourceDir, "b.txt"))
              throw new Error("publication failed");
            await fs.link(from, to);
          },
          lstat: async (target, options) => {
            const stat = await fs.lstat(target, options);
            const real = (await fs.lstat(target, { bigint: true })).ino;
            if (target === destination && ++targetChecks === 2) {
              await fs.unlink(destination);
              await fs.writeFile(destination, "replacement destination");
              replacement = (await fs.lstat(destination, { bigint: true })).ino;
            }
            return modeled(stat, real);
          },
          rename: async (from, to) => {
            await fs.rename(from, to);
            if (from === destination && conflictingRestore) {
              retained = to;
              await fs.writeFile(destination, "newer destination");
            }
          },
        },
      }),
      conflictingRestore
        ? /Destination data was retained/
        : /publication failed/,
    );
    assert.equal(
      await fs.readFile(destination, "utf8"),
      conflictingRestore ? "newer destination" : "replacement destination",
    );
    if (conflictingRestore)
      assert.equal(
        await fs.readFile(retained, "utf8"),
        "replacement destination",
      );
    for (const name of ["a.txt", "b.txt"])
      assert.equal(
        await fs.readFile(path.join(f.sourceDir, name), "utf8"),
        name,
      );
  }
});

test("copies and moves keep times to the nearest millisecond without drifting", async (t) => {
  // 0.7 ms past a millisecond. A bigint stat's Date would drop it.
  const seconds = 1730000000.1237;
  const nearest = Math.round(seconds * 1000);
  for (const mode of ["copy", "move"]) {
    const f = await fixture(t);
    const source = path.join(f.sourceDir, "pack", "level.dat");
    await fs.mkdir(path.dirname(source));
    await fs.writeFile(source, "world data");
    await fs.utimes(source, seconds, seconds);
    await fs.utimes(path.dirname(source), seconds, seconds);
    const exact = (await fs.stat(source)).mtimeMs;
    if (Math.round(exact) !== nearest || exact === nearest) {
      t.diagnostic("This filesystem does not keep sub-millisecond times.");
      continue;
    }
    if (mode === "move") await fs.mkdir(path.join(f.sourceDir, "moved"));
    await f.copy({
      paths: ["pack"],
      ...(mode === "move"
        ? { serverDir: f.sourceDir, mode, destinationPath: "moved" }
        : {}),
    });
    const root =
      mode === "move" ? path.join(f.sourceDir, "moved") : f.serverDir;
    // A moved file is the same file, so it keeps its exact time. Written
    // copies and recreated folders get the time to the nearest millisecond.
    assert.equal(
      (await fs.stat(path.join(root, "pack", "level.dat"))).mtimeMs,
      mode === "move" ? exact : nearest,
    );
    assert.equal((await fs.stat(path.join(root, "pack"))).mtimeMs, nearest);
  }
});

test("same-server copy rejects its source and descendants, unsafe names and file/folder collisions before writing", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.sourceDir, "mods", "nested"), { recursive: true });
  await fs.writeFile(path.join(f.sourceDir, "mods", "proof"), "original");
  for (const destinationPath of ["", "mods", "mods/nested"])
    await assert.rejects(
      f.copy({ serverDir: f.sourceDir, paths: ["mods"], destinationPath }),
      { status: 409 },
    );
  await fs.writeFile(path.join(f.serverDir, "mods"), "existing file");
  await assert.rejects(f.copy({ paths: ["mods"] }), { status: 409 });
  assert.equal(
    await fs.readFile(path.join(f.serverDir, "mods"), "utf8"),
    "existing file",
  );
  for (const paths of [
    ["../outside"],
    ["/outside"],
    [""],
    ["mods\\proof"],
    ["mods/../proof"],
  ])
    await assert.rejects(f.copy({ paths }), { status: 400 });
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "mods", "proof"), "utf8"),
    "original",
  );
});

test("copy rejects source junctions and target parent junctions without touching outside data", async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.root, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret"), "outside");
  await fs.symlink(
    outside,
    path.join(f.sourceDir, "link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(f.copy({ paths: ["link"] }), /symbolic links/i);
  await fs.writeFile(path.join(f.sourceDir, "proof"), "inside");
  await fs.symlink(
    outside,
    path.join(f.serverDir, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    f.copy({ paths: ["proof"], destinationPath: "linked" }),
    /symbolic links/i,
  );
  assert.deepEqual(await fs.readdir(outside), ["secret"]);
});

test("a racing destination is never overwritten and partial copy counts describe only completed data", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.sourceDir, "a"), "first");
  await fs.writeFile(path.join(f.sourceDir, "b"), "second");
  const open = fs.open;
  await assert.rejects(
    f.copy({
      paths: ["a", "b"],
      fileSystem: {
        ...fs,
        open: async (target, flags, ...args) => {
          if (target === path.join(f.serverDir, "b") && flags === "wx")
            await fs.writeFile(target, "external change");
          return open(target, flags, ...args);
        },
      },
    }),
    (cause) => {
      assert.equal(cause.code, "EEXIST");
      assert.equal(cause.transferResult.copiedFiles, 1);
      return true;
    },
  );
  assert.equal(await fs.readFile(path.join(f.serverDir, "a"), "utf8"), "first");
  assert.equal(
    await fs.readFile(path.join(f.serverDir, "b"), "utf8"),
    "external change",
  );
  assert.equal(
    await fs.readFile(path.join(f.sourceDir, "b"), "utf8"),
    "second",
  );
});

test("source changes or revoked access remove only the incomplete new file and preserve originals", async (t) => {
  for (const mode of ["change", "revoke"]) {
    const f = await fixture(t);
    const source = path.join(f.sourceDir, "proof");
    await fs.writeFile(source, Buffer.alloc(2_100_000, 40));
    const open = fs.open;
    let changed = false;
    await assert.rejects(
      f.copy({
        paths: ["proof"],
        assertAccess: async () => {
          if (mode === "revoke" && changed)
            throw Object.assign(new Error("permission revoked"), {
              status: 403,
            });
        },
        fileSystem: {
          ...fs,
          open: async (...args) => {
            const handle = await open(...args);
            if (args[0] !== source || args[1] !== "r") return handle;
            return {
              stat: (...options) => handle.stat(...options),
              close: () => handle.close(),
              read: async (...readArgs) => {
                const result = await handle.read(...readArgs);
                if (!changed) {
                  changed = true;
                  if (mode === "change") await fs.appendFile(source, "changed");
                }
                return result;
              },
            };
          },
        },
      }),
      (cause) => {
        assert.equal(cause.status, mode === "change" ? 409 : 403);
        assert.equal(cause.transferResult.copiedFiles, 0);
        return true;
      },
    );
    await missing(path.join(f.serverDir, "proof"));
    assert.ok((await fs.stat(source)).size >= 2_100_000);
  }
});

test("copy cleanup keeps a same-named file that took over a moved partial copy's FAT file ID and creation time", async (t) => {
  // FAT and exFAT file IDs are directory entry positions. A partial copy moved
  // to another folder gets a new ID, and a file then created under its old
  // name can take the old entry's ID and, by tunneling, its creation time.
  // Only the copy's still-open handle tells them apart.
  const f = await fixture(t);
  const source = path.join(f.sourceDir, "proof");
  const destination = path.join(f.serverDir, "proof");
  await fs.writeFile(source, Buffer.alloc(2_100_000, 40));
  const collision = fileIdCollision();
  const open = fs.open;
  let moved = false;
  await assert.rejects(
    f.copy({
      paths: ["proof"],
      fileSystem: {
        ...fs,
        lstat: collision.wrap(fs.lstat),
        open: async (...args) => {
          const handle = await open(...args);
          if (args[0] === destination && args[1] === "wx") {
            collision.set(
              (await handle.stat({ bigint: true })).ino,
              ORIGINAL_ID,
            );
            return collision.wrapHandle(handle);
          }
          if (args[0] !== source || args[1] !== "r") return handle;
          return {
            stat: (...options) => handle.stat(...options),
            close: () => handle.close(),
            read: async (...readArgs) => {
              const result = await handle.read(...readArgs);
              if (moved) return result;
              moved = true;
              const partial = (await fs.lstat(destination, { bigint: true }))
                .ino;
              await fs.rename(destination, path.join(f.root, "moved-partial"));
              await fs.writeFile(destination, "replacement");
              collision.set(partial, ORIGINAL_ID + 4096n);
              collision.set(
                (await fs.lstat(destination, { bigint: true })).ino,
                ORIGINAL_ID,
              );
              throw Object.assign(new Error("fixture read failure"), {
                code: "EIO",
              });
            },
          };
        },
      },
    }),
    /fixture read failure/,
  );
  assert.equal(moved, true);
  assert.equal(await fs.readFile(destination, "utf8"), "replacement");
});

test(
  "cut and paste works where birth times mirror ctime, as on Linux without statx",
  { skip: ["win32", "darwin"].includes(process.platform) },
  async (t) => {
    // libuv then reports ctime as the birth time, so the hard link that a move
    // publishes changes it. Identity falls back to the exact device and file ID.
    const f = await fixture(t);
    const { stdout } = await execFileAsync(process.execPath, [
      fileURLToPath(
        new URL("./fixtures/mirrored-birthtimes.mjs", import.meta.url),
      ),
      f.sourceDir,
    ]);
    assert.deepEqual(JSON.parse(stdout), { detected: true, moved: "world" });
    await missing(path.join(f.sourceDir, "level.dat"));
  },
);

test("nested upload preserves paths and empty directories while refusing overwrite and malformed batches", async (t) => {
  const f = await fixture(t);
  const temporary = path.join(f.root, "upload");
  await fs.writeFile(temporary, "mod bytes");
  const files = [{ path: temporary, originalname: "example.jar" }];
  const options = {
    serverDir: f.serverDir,
    safePath,
    files,
    fields: {
      paths: JSON.stringify(["pack/mods/example.jar"]),
      directories: JSON.stringify(["pack/empty"]),
      modified: JSON.stringify([Date.parse("2022-01-01Z")]),
    },
  };
  const result = await uploadServerFiles(options);
  assert.deepEqual(result, { uploaded: 1, directories: 3 });
  assert.equal(
    await fs.readFile(
      path.join(f.serverDir, "pack", "mods", "example.jar"),
      "utf8",
    ),
    "mod bytes",
  );
  assert.deepEqual(
    await fs.readdir(path.join(f.serverDir, "pack", "empty")),
    [],
  );
  assert.equal(
    (
      await fs.stat(path.join(f.serverDir, "pack", "mods", "example.jar"))
    ).mtime.toISOString(),
    "2022-01-01T00:00:00.000Z",
  );
  await assert.rejects(uploadServerFiles(options), { status: 409 });
  for (const fields of [
    { paths: "[]" },
    { paths: '["../outside"]' },
    { directories: "null" },
    { modified: '["yesterday"]' },
    { paths: '["file"]', directories: '["file/nested"]' },
  ])
    await assert.rejects(uploadServerFiles({ ...options, fields }), (cause) =>
      [400, 409].includes(cause.status),
    );
  await missing(path.join(f.root, "outside"));
});

async function apiFixture(t) {
  const f = await fixture(t);
  const fleet = await createFleet({
    dataDir: path.join(f.root, "panel"),
    useEnvironment: false,
    scheduler: false,
    remoteListen: false,
    publicAddress: { resolve: async () => null },
  });
  const listener = await new Promise((resolve) => {
    const server = fleet.app.listen(0, "127.0.0.1", () => resolve(server));
  });
  const base = `http://127.0.0.1:${listener.address().port}`;
  const request = async (route, init = {}, id) => {
    const response = await fetch(base + route, {
      ...init,
      headers: { ...(id ? { "X-Server-Id": id } : {}), ...init.headers },
    });
    return { status: response.status, body: await response.json() };
  };
  const first = (await request("/api/servers")).body.defaultServerId;
  const added = await request(
    "/api/servers",
    json({
      name: "Destination",
      mode: "live",
      port: 25566,
      memoryLimitMB: 2048,
    }),
  );
  assert.equal(added.status, 201);
  const second = added.body.server.id;
  const close = async () => {
    await fleet.close();
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  };
  return { ...f, fleet, request, first, second, close };
}

test("file rename preserves nested file contents and supports case-only changes", async (t) => {
  const f = await apiFixture(t);
  try {
    const dir = path.join(f.fleet.runtimes.get(f.first).serverDir, "pack");
    await fs.mkdir(dir);
    const bytes = Buffer.from([0x50, 0x4b, 0, 0xff]);
    await fs.writeFile(path.join(dir, "old.jar"), bytes);
    const listing = await f.request("/api/files?path=pack", {}, f.first);
    assert.equal(listing.body.supportsFileRename, true);
    for (const [source, name] of [
      ["old.jar", "new.jar"],
      ["new.jar", "New.jar"],
      ["New.jar", "New.jar"],
    ]) {
      const renamed = await f.request(
        "/api/files/rename",
        json({ path: `pack/${source}`, name }),
        f.first,
      );
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
      assert.equal(renamed.body.path, `pack/${name}`);
      assert.deepEqual(await fs.readdir(dir), [name]);
      assert.deepEqual(await fs.readFile(path.join(dir, name)), bytes);
    }
  } finally {
    await f.close();
  }
});

test("folder rename preserves nested files and empty folders across name and case changes", async (t) => {
  const f = await apiFixture(t);
  try {
    const pack = path.join(f.fleet.runtimes.get(f.first).serverDir, "pack");
    const nested = path.join(pack, "client.mods", "nested");
    const bytes = Buffer.from([0x50, 0x4b, 0, 0xff]);
    await fs.mkdir(path.join(nested, "empty"), { recursive: true });
    await fs.writeFile(path.join(nested, "mod.jar"), bytes);
    const original = await fs.stat(path.dirname(nested));
    const listing = await f.request("/api/files?path=pack", {}, f.first);
    assert.equal(listing.body.supportsFolderRename, true);
    for (const [source, name] of [
      ["client.mods", "mods"],
      ["mods", "Mods"],
      ["Mods", "Mods"],
    ]) {
      const response = await f.request(
        "/api/files/rename",
        json({ path: `pack/${source}`, name, type: "directory" }),
        f.first,
      );
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.path, `pack/${name}`);
      assert.deepEqual(await fs.readdir(pack), [name]);
      assert.equal((await fs.stat(path.join(pack, name))).ino, original.ino);
      const contents = path.join(pack, name, "nested");
      assert.deepEqual(await fs.readdir(path.join(contents, "empty")), []);
      assert.deepEqual(
        await fs.readFile(path.join(contents, "mod.jar")),
        bytes,
      );
    }
    const empty = await f.request(
      "/api/files/rename",
      json({
        path: "pack/Mods/nested/empty",
        name: "vacant",
        type: "directory",
      }),
      f.first,
    );
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.equal(empty.body.path, "pack/Mods/nested/vacant");
    assert.deepEqual(
      (await fs.readdir(path.join(pack, "Mods", "nested"))).sort(),
      ["mod.jar", "vacant"],
    );
  } finally {
    await f.close();
  }
});

test("folder rename refuses existing files and folders, invalid names and linked paths", async (t) => {
  const f = await apiFixture(t);
  try {
    const pack = path.join(f.fleet.runtimes.get(f.first).serverDir, "pack");
    const outside = path.join(f.root, "outside");
    const sourceFile = path.join(pack, "source", "first.jar");
    const occupiedFile = path.join(pack, "occupied", "second.jar");
    await fs.mkdir(path.join(outside, "safe"), { recursive: true });
    await fs.mkdir(path.join(pack, "source"), { recursive: true });
    await fs.writeFile(sourceFile, "source bytes");
    await fs.mkdir(path.join(pack, "empty"));
    await fs.mkdir(path.join(pack, "occupied"));
    await fs.writeFile(occupiedFile, "other bytes");
    await fs.writeFile(path.join(pack, "existing.jar"), "existing bytes");
    await fs.symlink(
      outside,
      path.join(pack, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const rename = (source, name, type = "directory") =>
      f.request(
        "/api/files/rename",
        json({ path: `pack/${source}`, name, type }),
        f.first,
      );
    for (const name of ["empty", "occupied", "existing.jar"])
      assert.equal((await rename("source", name)).status, 409, name);
    assert.equal((await rename("source", "../moved")).status, 400);
    assert.equal((await rename("existing.jar", "moved")).status, 409);
    assert.equal((await rename("source", "moved", "file")).status, 409);
    assert.equal((await rename("linked", "moved")).status, 400);
    assert.equal((await rename("linked/safe", "moved")).status, 400);
    assert.deepEqual(await fs.readdir(path.join(pack, "empty")), []);
    assert.deepEqual(await fs.readdir(path.join(pack, "occupied")), [
      "second.jar",
    ]);
    assert.equal(await fs.readFile(sourceFile, "utf8"), "source bytes");
    assert.equal(await fs.readFile(occupiedFile, "utf8"), "other bytes");
    assert.equal(
      await fs.readFile(path.join(pack, "existing.jar"), "utf8"),
      "existing bytes",
    );
    assert.deepEqual(await fs.readdir(outside), ["safe"]);
  } finally {
    await f.close();
  }
});

test("legacy file rename rejects directories, invalid names and occupied destinations including hard links", async (t) => {
  const f = await apiFixture(t);
  try {
    const dir = path.join(f.fleet.runtimes.get(f.first).serverDir, "pack");
    await fs.mkdir(path.join(dir, "folder"), { recursive: true });
    await fs.writeFile(path.join(dir, "first.jar"), "first");
    await fs.writeFile(path.join(dir, "second.jar"), "second");
    await fs.link(path.join(dir, "first.jar"), path.join(dir, "alias.jar"));
    const rename = (source, name) =>
      f.request(
        "/api/files/rename",
        json({ path: `pack/${source}`, name }),
        f.first,
      );
    for (const name of ["../escape.jar", "child/name.jar", "CON", ""]) {
      assert.equal((await rename("first.jar", name)).status, 400, name);
    }
    assert.equal((await rename("folder", "new-folder")).status, 409);
    for (const name of ["second.jar", "alias.jar", "folder"]) {
      assert.equal((await rename("first.jar", name)).status, 409, name);
    }
    assert.deepEqual((await fs.readdir(dir)).sort(), [
      "alias.jar",
      "first.jar",
      "folder",
      "second.jar",
    ]);
    assert.equal(
      await fs.readFile(path.join(dir, "first.jar"), "utf8"),
      "first",
    );
    assert.equal(
      await fs.readFile(path.join(dir, "second.jar"), "utf8"),
      "second",
    );
  } finally {
    await f.close();
  }
});

test("fleet copy supports two local servers, request history and no overwrite on replay", async (t) => {
  const f = await apiFixture(t);
  try {
    const source = f.fleet.runtimes.get(f.first).serverDir,
      target = f.fleet.runtimes.get(f.second).serverDir;
    await fs.mkdir(path.join(source, "mods", "empty"), { recursive: true });
    await fs.writeFile(path.join(source, "mods", "proof.jar"), "jar bytes");
    const requestId = randomUUID(),
      body = {
        sourceServerId: f.first,
        paths: ["mods"],
        destinationPath: "",
        requestId,
      };
    const copied = await f.request("/api/files/copy", json(body), f.second);
    assert.equal(copied.status, 201, JSON.stringify(copied));
    assert.deepEqual(copied.body, {
      copiedFiles: 1,
      copiedDirectories: 2,
      paths: ["mods"],
    });
    assert.equal(
      await fs.readFile(path.join(target, "mods", "proof.jar"), "utf8"),
      "jar bytes",
    );
    await fs.writeFile(
      path.join(target, "mods", "proof.jar"),
      "changed destination",
    );
    assert.deepEqual(
      await f.request(
        "/api/files/copy",
        json({ ...body, requestId: requestId.toUpperCase() }),
        f.second,
      ),
      copied,
    );
    assert.equal(
      await fs.readFile(path.join(target, "mods", "proof.jar"), "utf8"),
      "changed destination",
    );
    assert.equal(
      (
        await f.request(
          `/api/files/copy-operation?requestId=${requestId}`,
          {},
          f.second,
        )
      ).body.operation.status,
      "completed",
    );
    assert.equal(
      (
        await f.request(
          `/api/files/copy-operation?requestId=${requestId}`,
          {},
          f.first,
        )
      ).body.operation,
      null,
    );
    assert.equal(
      (
        await f.request(
          "/api/files/copy",
          json({ ...body, requestId: randomUUID() }),
          f.second,
        )
      ).status,
      409,
    );
    assert.equal(
      await fs.readFile(path.join(source, "mods", "proof.jar"), "utf8"),
      "jar bytes",
    );
  } finally {
    await f.close();
  }
});

test("cut API replays completed moves without repeating them and rejects different operation modes", async (t) => {
  const f = await apiFixture(t);
  try {
    const source = f.fleet.runtimes.get(f.first).serverDir;
    await fs.mkdir(path.join(source, "destination"));
    await fs.writeFile(path.join(source, "proof.txt"), "proof");
    const body = {
      mode: "move",
      sourceServerId: f.first,
      paths: ["proof.txt"],
      destinationPath: "destination",
      requestId: randomUUID(),
    };
    const moved = await f.request("/api/files/copy", json(body), f.first);
    assert.equal(moved.status, 201, JSON.stringify(moved.body));
    assert.equal(moved.body.mode, "move");
    await missing(path.join(source, "proof.txt"));
    assert.deepEqual(
      await f.request("/api/files/copy", json(body), f.first),
      moved,
    );
    assert.equal(
      (
        await f.request(
          "/api/files/copy",
          json({ ...body, mode: "copy" }),
          f.first,
        )
      ).status,
      409,
    );
    assert.equal(
      (await f.request("/api/files/copy", json(body), f.second)).status,
      400,
    );
    assert.equal(
      (
        await f.request(
          `/api/files/copy-operation?requestId=${body.requestId}`,
          {},
          f.first,
        )
      ).body.operation.mode,
      "move",
    );
  } finally {
    await f.close();
  }
});

test("cross-server copy holds both runtimes through disconnect and graceful shutdown", async (t) => {
  const f = await apiFixture(t),
    entered = deferred(),
    release = deferred();
  try {
    const source = f.fleet.runtimes.get(f.first).serverDir,
      target = f.fleet.runtimes.get(f.second).serverDir;
    const file = path.join(source, "large.bin");
    await fs.writeFile(file, Buffer.alloc(2_100_000, 55));
    const open = fs.open;
    let reads = 0;
    t.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args);
      if (args[0] !== file || args[1] !== "r") return handle;
      return {
        stat: (...options) => handle.stat(...options),
        close: () => handle.close(),
        read: async (...readArgs) => {
          if (++reads === 2) {
            entered.resolve();
            await release.promise;
          }
          return handle.read(...readArgs);
        },
      };
    });
    const abort = new AbortController(),
      requestId = randomUUID();
    const pending = f
      .request(
        "/api/files/copy",
        {
          ...json({ sourceServerId: f.first, paths: ["large.bin"], requestId }),
          signal: abort.signal,
        },
        f.second,
      )
      .catch((cause) => cause);
    await entered.promise;
    const operation = (
      await f.request(
        `/api/files/copy-operation?requestId=${requestId}`,
        {},
        f.second,
      )
    ).body.operation;
    assert.equal(operation.status, "running");
    assert.ok(
      operation.bytesProcessed > 0 &&
        operation.bytesProcessed < operation.totalBytes,
    );
    for (const id of [f.first, f.second]) {
      assert.equal(
        (await f.request("/api/files?path=large.bin", { method: "DELETE" }, id))
          .status,
        409,
      );
      assert.equal(
        (await f.request("/api/backups", json({ name: "blocked" }), id)).status,
        409,
      );
      assert.throws(
        () => f.fleet.runtimes.get(id).assertRemovable(),
        /current operation/,
      );
    }
    abort.abort();
    await pending;
    let closed = false;
    const closing = f.fleet.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closed, false);
    release.resolve();
    await closing;
    assert.deepEqual(
      await fs.readFile(path.join(target, "large.bin")),
      await fs.readFile(file),
    );
  } finally {
    release.resolve();
    await f.close();
  }
});

test("200-plus nested uploads complete as bounded sequential batches and preserve empty directories", async (t) => {
  const f = await apiFixture(t);
  try {
    const target = f.fleet.runtimes.get(f.first).serverDir;
    const directoryForm = new FormData();
    directoryForm.append(
      "directories",
      JSON.stringify(["modpack/empty", "modpack/mods"]),
    );
    assert.equal(
      (
        await f.request(
          "/api/files/upload",
          { method: "POST", body: directoryForm },
          f.first,
        )
      ).status,
      201,
    );
    for (let start = 0; start < 205; start += 20) {
      const form = new FormData(),
        paths = [],
        modified = [];
      for (let i = start; i < Math.min(start + 20, 205); i++) {
        form.append("files", new Blob([`jar ${i}`]), `mod-${i}.jar`);
        paths.push(`modpack/mods/mod-${i}.jar`);
        modified.push(Date.parse("2022-01-01Z"));
      }
      form.append("paths", JSON.stringify(paths));
      form.append("modified", JSON.stringify(modified));
      const uploaded = await f.request(
        "/api/files/upload",
        { method: "POST", body: form },
        f.first,
      );
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded));
      assert.equal(uploaded.body.uploaded, paths.length);
    }
    assert.equal(
      (await fs.readdir(path.join(target, "modpack", "mods"))).length,
      205,
    );
    assert.deepEqual(
      await fs.readdir(path.join(target, "modpack", "empty")),
      [],
    );
    assert.equal(
      await fs.readFile(
        path.join(target, "modpack", "mods", "mod-204.jar"),
        "utf8",
      ),
      "jar 204",
    );
    const oversized = new FormData();
    for (let i = 0; i <= MAX_UPLOAD_FILES_PER_BATCH; i++)
      oversized.append("files", new Blob(["one"]), `too-many-${i}.jar`);
    assert.equal(
      (
        await f.request(
          "/api/files/upload",
          { method: "POST", body: oversized },
          f.first,
        )
      ).status,
      400,
    );
    await missing(path.join(target, "too-many-0.jar"));
  } finally {
    await f.close();
  }
});

test("direct nested upload APIs reject reserved and invalid names before creating parent folders", async (t) => {
  const f = await apiFixture(t);
  try {
    const target = f.fleet.runtimes.get(f.first).serverDir;
    const before = await fs.readdir(target);
    for (const name of [
      "NUL",
      "CON.jar",
      "trailing.",
      "trailing ",
      "bad?name",
      "control\u0001name",
    ]) {
      for (const kind of ["file", "directory"]) {
        const form = new FormData();
        if (kind === "file") {
          form.append("files", new Blob(["bytes"]), "innocent.jar");
          form.append("paths", JSON.stringify([`new-parent/${name}`]));
        } else {
          form.append("directories", JSON.stringify([`new-parent/${name}`]));
        }
        const result = await f.request(
          "/api/files/upload",
          { method: "POST", body: form },
          f.first,
        );
        assert.equal(result.status, 400, `${kind}: ${JSON.stringify(name)}`);
        assert.equal(result.body.uploaded, 0);
        assert.equal(result.body.directories, 0);
      }
    }
    assert.deepEqual(await fs.readdir(target), before);
    await missing(path.join(target, "new-parent"));
  } finally {
    await f.close();
  }
});

import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { t as list, x as extract } from "tar";
import { EXACT, sameFile } from "./file-identity.mjs";
import {
  assertInactiveOwner,
  claimBackupJournal,
  fileIdentity,
  optionalStat,
  persistJournal,
  sameIdentity,
  syncDirectory,
} from "./backup-journal.mjs";

const failure = (status, message, cause) =>
  Object.assign(new Error(message, { cause }), { status });
const canonical = (value) =>
  process.platform === "win32" ? value.toLowerCase() : value;
const sharingRetryDelays = [50, 100, 200, 400, 800, 1000, 1000, 1000];

// FAT32 and exFAT file IDs are directory-entry offsets: a folder keeps its ID
// when renamed within its folder, but gets a new one when it moves to another
// folder, as both of a restore's folders do. Windows CI measured this on every
// attempt, while NTFS and ReFS kept the ID. Move an empty folder the same way
// inside the private workspace to learn which applies before touching the
// server. Leftovers are removed with the workspace.
async function movesKeepFolderIdentity(workspace) {
  const source = path.join(workspace, "probe");
  const moved = path.join(workspace, "probe-moved");
  await fs.mkdir(source);
  await fs.mkdir(path.join(source, "folder"));
  const before = await fs.lstat(path.join(source, "folder"), EXACT);
  await fs.rename(path.join(source, "folder"), moved);
  return sameFile(await fs.lstat(moved, EXACT), before);
}

// Where moves change folder IDs, the promoted tree is recognized by a marker
// file with a random name and token that only this restore wrote into it.
const markerName =
  /^\.mc-server-ui-restore-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
async function holdsMarker(directory, marker) {
  if (
    !marker ||
    typeof marker.name !== "string" ||
    !markerName.test(marker.name) ||
    typeof marker.token !== "string" ||
    !/^[0-9a-f]{64}$/.test(marker.token)
  )
    return false;
  const file = path.join(directory, marker.name);
  const stat = await optionalStat(file);
  return (
    !!stat &&
    stat.isFile() &&
    !stat.isSymbolicLink() &&
    stat.size === BigInt(marker.token.length) &&
    (await fs.readFile(file, "utf8")) === marker.token
  );
}
async function writeMarker(directory) {
  const marker = {
    name: `.mc-server-ui-restore-${randomUUID()}`,
    token: randomBytes(32).toString("hex"),
  };
  const file = path.join(directory, marker.name);
  try {
    await fs.writeFile(file, marker.token, { flag: "wx", flush: true });
  } catch (cause) {
    await fs.rm(file, { force: true }).catch(() => {});
    throw cause;
  }
  return marker;
}
// The exact identity of the folder now at `root`, if it is the one this
// restore just moved there: the same file as `expected`, or, where moves
// change folder IDs, a folder on its device holding `marker`.
async function movedInto(root, expected, marker) {
  const live = await fs.lstat(root, EXACT);
  return live.isDirectory() &&
    !live.isSymbolicLink() &&
    canonical(await fs.realpath(root)) === canonical(root) &&
    (sameFile(live, expected) ||
      (!!marker &&
        String(live.dev) === String(expected.dev) &&
        (await holdsMarker(root, marker))))
    ? fileIdentity(live)
    : null;
}
const removeMarker = async (directory, marker) => {
  if (!markerName.test(marker?.name ?? "")) return;
  await fs.rm(path.join(directory, marker.name), {
    force: true,
    maxRetries: 6,
    retryDelay: 100,
  });
  await syncDirectory(directory);
};

async function cleanupWorkspace(workspace) {
  // Keep the journal until all large tree cleanup is complete. A kill during
  // cleanup can then be reconciled using the still-active root's identity.
  for (const name of await fs.readdir(workspace)) {
    if (name === "transaction.json") continue;
    await fs.rm(path.join(workspace, name), {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 100,
    });
  }
  await fs.rm(path.join(workspace, "transaction.json"), { force: true });
  await fs.rmdir(workspace);
}

// Resolve an interrupted replacement before any caller creates a missing root.
// The directory identities distinguish our two trees from external replacements;
// ambiguous states remain untouched and make only this server unavailable.
// Identities are exact: a "completed" verdict removes the original tree.
export async function reconcileInterruptedRestores(serverDir) {
  const root = path.resolve(serverDir);
  const parent = path.dirname(root);
  const names = await fs.readdir(parent).catch((cause) => {
    if (cause.code === "ENOENT") return [];
    throw cause;
  });
  const recovered = [];
  for (const name of names.filter((name) =>
    name.startsWith(`.${path.basename(root)}-restore-`),
  )) {
    const workspace = path.join(parent, name);
    const journal = path.join(workspace, "transaction.json");
    const blocked = (detail) =>
      failure(
        409,
        `An interrupted backup restore needs recovery at ${workspace}. ${detail} Original and staged files were preserved. Do not start the server until this is resolved.`,
      );
    const workspaceStat = await optionalStat(workspace);
    if (
      !workspaceStat?.isDirectory() ||
      workspaceStat.isSymbolicLink() ||
      canonical(await fs.realpath(workspace)) !== canonical(workspace)
    )
      throw blocked("The recovery folder changed.");
    let record;
    try {
      const journalStat = await fs.lstat(journal);
      if (!journalStat.isFile() || journalStat.isSymbolicLink())
        throw new Error("Invalid journal.");
      record = JSON.parse(await fs.readFile(journal, "utf8"));
    } catch {
      if ((await fs.readdir(workspace)).length === 0) {
        await fs.rmdir(workspace);
        continue;
      }
      throw blocked("The transaction journal could not be read.");
    }
    if (
      record.version !== 1 ||
      canonical(record.root ?? "") !== canonical(root) ||
      record.workspace !== workspace ||
      !sameIdentity(workspaceStat, record.workspaceIdentity)
    )
      throw blocked("The transaction journal does not match these folders.");
    assertInactiveOwner(record, workspace);
    const previous = path.join(workspace, "previous");
    const staged = path.join(workspace, "restored");
    const [live, old, pending] = await Promise.all([
      optionalStat(root),
      optionalStat(previous),
      optionalStat(staged),
    ]);
    // Where moves change folder IDs, the journal also holds the identities the
    // folders had after each move, and the promoted tree holds the marker.
    const original = [record.original, record.previous].find((identity) =>
      sameIdentity(old, identity),
    );
    // A kill right after the original moved can precede journaling its new
    // identity there. Moving it back deletes nothing, so a folder this restore
    // put in its private workspace may be moved back unverified on such
    // volumes; deleting it ("completed") still requires its identity.
    const unjournaledOriginal =
      !!record.marker &&
      !record.previous &&
      !!old &&
      old.isDirectory() &&
      !old.isSymbolicLink() &&
      String(old.dev) === String(record.original?.dev);
    const promoted =
      !!live &&
      live.isDirectory() &&
      !live.isSymbolicLink() &&
      (sameIdentity(live, record.staged) ||
        sameIdentity(live, record.active) ||
        (!!record.marker &&
          canonical(await fs.realpath(root)) === canonical(root) &&
          String(live.dev) === String(record.staged?.dev) &&
          (await holdsMarker(root, record.marker))));
    // A rollback on such volumes journals a marker before moving the original
    // back, and the identity it had there afterwards.
    const reinstated =
      !!live &&
      live.isDirectory() &&
      !live.isSymbolicLink() &&
      (sameIdentity(live, record.original) ||
        sameIdentity(live, record.rolledBack) ||
        (!!record.rollbackMarker &&
          canonical(await fs.realpath(root)) === canonical(root) &&
          String(live.dev) === String(record.original?.dev) &&
          (await holdsMarker(root, record.rollbackMarker))));
    let detail;
    if (reinstated && !old) {
      if (record.rollbackMarker)
        await removeMarker(root, record.rollbackMarker);
      detail =
        "The interrupted restore did not replace the server; the original files remain active.";
    } else if (
      !live &&
      (original || unjournaledOriginal) &&
      sameIdentity(pending, record.staged)
    ) {
      await renameDirectory(previous, root, original ?? old);
      await syncDirectory(parent);
      detail =
        "The interrupted restore was rolled back; the original server files are active.";
    } else if (promoted && !pending && (!old || original)) {
      if (record.marker) await removeMarker(root, record.marker);
      detail =
        "The interrupted restore had completed replacement; the restored server files are active.";
    } else
      throw blocked(
        "The active, original or staged folder has an unexpected identity.",
      );
    recovered.push(detail);
    await cleanupWorkspace(workspace);
    await syncDirectory(parent);
  }
  return recovered;
}

// `expected` is an exact stat or a journal identity (see backup-journal.mjs).
async function renameDirectory(source, destination, expected) {
  const original = expected ?? (await fs.lstat(source, EXACT));
  for (let attempt = 0; ; attempt++) {
    const current = await fs.lstat(source, EXACT);
    if (
      !current.isDirectory() ||
      !sameIdentity(current, original) ||
      canonical(await fs.realpath(source)) !== canonical(source)
    )
      throw failure(
        409,
        "The server folder changed during restore. No replacement was attempted.",
      );
    try {
      await fs.lstat(destination);
      throw failure(
        409,
        "Another application created the destination folder during restore. It was not overwritten.",
      );
    } catch (cause) {
      if (cause.code !== "ENOENT") throw cause;
    }
    try {
      await fs.rename(source, destination);
      return;
    } catch (cause) {
      // Windows refuses to rename a tree while any child file is open without
      // delete sharing. Scanners can briefly hold newly extracted JARs even
      // after tar has closed all of its own handles. Never force-delete a path.
      if (
        process.platform !== "win32" ||
        !["EPERM", "EACCES", "EBUSY"].includes(cause.code) ||
        attempt >= sharingRetryDelays.length
      )
        throw cause;
      await delay(sharingRetryDelays[attempt]);
    }
  }
}

// Reject ambiguous Windows names on every platform so an archive cannot change
// its meaning when a panel or backup is moved to another computer.
function archiveManifest() {
  const entries = new Map();
  const ancestors = new Set();
  let bytes = 0;
  let invalid;
  return {
    filter(raw, entry) {
      if (invalid) return false;
      const name = raw.replace(/^(?:\.\/)+/, "").replace(/\/$/, "");
      const directory = entry.type === "Directory";
      const parts = name.split("/");
      if (
        !["Directory", "File", "OldFile"].includes(entry.type) ||
        raw.includes("\\") ||
        raw.startsWith("/") ||
        (name !== "." &&
          name !== "" &&
          parts.some(
            (part) =>
              !part ||
              part === "." ||
              part === ".." ||
              /[\x00-\x1f<>:"|?*]/.test(part) ||
              /[. ]$/.test(part) ||
              /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
          )) ||
        ((!name || name === ".") && !directory) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      ) {
        invalid = failure(
          400,
          `This backup contains an unsafe archive entry: ${raw}.`,
        );
        return false;
      }
      if (!name || name === ".") return true;
      const key = name.toLowerCase();
      const parents = parts.slice(0, -1).map((_, index) =>
        parts
          .slice(0, index + 1)
          .join("/")
          .toLowerCase(),
      );
      if (
        entries.has(key) ||
        parents.some((parent) => entries.get(parent) === "file") ||
        (!directory && ancestors.has(key))
      ) {
        invalid = failure(
          400,
          `This backup contains conflicting archive paths: ${raw}.`,
        );
        return false;
      }
      entries.set(key, directory ? "directory" : "file");
      parents.forEach((parent) => ancestors.add(parent));
      if (!directory) bytes += entry.size;
      if (!Number.isSafeInteger(bytes) || entries.size > 1_000_000)
        invalid = failure(
          400,
          "This backup contains too many files or an invalid total size.",
        );
      return !invalid;
    },
    get bytes() {
      return bytes;
    },
    check() {
      if (invalid) throw invalid;
    },
  };
}

export async function validateBackupArchive(archive) {
  const manifest = archiveManifest();
  await list({ file: archive, strict: true, filter: manifest.filter });
  manifest.check();
}

export async function restoreBackupArchive(
  serverDir,
  archive,
  { validate } = {},
) {
  const root = path.resolve(serverDir);
  const parent = path.dirname(root);
  const rootStat = await fs.lstat(root, EXACT);
  if (
    parent === root ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory() ||
    canonical(await fs.realpath(root)) !== canonical(root)
  )
    throw failure(
      409,
      "The server folder must be a regular folder before restoring a backup.",
    );
  const archiveStat = await fs.lstat(archive);
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink())
    throw failure(400, "The backup archive is not a regular file.");

  // A sibling workspace stays on the server's drive, even for imported servers.
  // Keep the original tree until both the extraction and replacement succeed.
  const workspace = await fs.mkdtemp(
    path.join(parent, `.${path.basename(root)}-restore-`),
  );
  const staged = path.join(workspace, "restored");
  const previous = path.join(workspace, "previous");
  const snapshot = path.join(workspace, "backup.tar.gz");
  const journal = path.join(workspace, "transaction.json");
  const releaseJournal = claimBackupJournal(workspace);
  const transaction = {
    version: 1,
    ownerPid: process.pid,
    root,
    workspace,
    workspaceIdentity: fileIdentity(await fs.lstat(workspace, EXACT)),
    original: fileIdentity(rootStat),
    staged: null,
    phase: "preparing",
  };
  let preserveWorkspace = false;
  let restored = false;
  let restoredRoot;
  let restoreError;
  let marker;
  let warning = null;
  try {
    await persistJournal(journal, transaction);
    const keepsIdentity = await movesKeepFolderIdentity(workspace);
    const available = await fs.statfs(parent);
    if (available.bavail * available.bsize < archiveStat.size)
      throw failure(
        409,
        "There is not enough free space on the server's drive to safely restore this backup. Free space and try again.",
      );
    await fs.copyFile(archive, snapshot);
    const manifest = archiveManifest();
    try {
      await list({ file: snapshot, strict: true, filter: manifest.filter });
      manifest.check();
    } catch (cause) {
      throw failure(400, `Cannot restore this backup: ${cause.message}`, cause);
    }
    const storage = await fs.statfs(parent);
    if (storage.bavail * storage.bsize < manifest.bytes)
      throw failure(
        409,
        "There is not enough free space on the server's drive to safely restore this backup. Free space and try again.",
      );
    await fs.mkdir(staged, { mode: Number(rootStat.mode) & 0o777 });
    const extraction = archiveManifest();
    let extractionError;
    await extract({
      file: snapshot,
      cwd: staged,
      preservePaths: false,
      preserveOwner: false,
      filter: extraction.filter,
      // Wait for the unpacker's close event, including pending writes, before
      // cleaning up a failed extraction. Strict warnings reject too early.
      onwarn: (_code, message) => {
        extractionError ??= failure(409, message);
      },
    });
    if (extractionError) throw extractionError;
    extraction.check();
    // Check the restored startup files before touching the live tree. Panel
    // launch settings are intentionally retained rather than silently restored.
    await validate?.(staged);
    if (!keepsIdentity) {
      marker = await writeMarker(staged);
      transaction.marker = marker;
    }
    const stagedRoot = fileIdentity(await fs.lstat(staged, EXACT));
    const current = await fs.lstat(root, EXACT);
    if (
      current.isSymbolicLink() ||
      !sameFile(current, rootStat) ||
      canonical(await fs.realpath(root)) !== canonical(root)
    )
      throw failure(
        409,
        "The server folder changed during restore. Try again.",
      );
    transaction.staged = stagedRoot;
    transaction.phase = "replacing";
    await persistJournal(journal, transaction);
    try {
      await renameDirectory(root, previous, rootStat);
    } catch (cause) {
      throw failure(
        409,
        `Restore could not move the current server folder. Your current server files were not changed. Close applications using this folder and try again. ${cause.message}`,
        cause,
      );
    }
    // Where moves change folder IDs, the original's new identity is the one
    // this rename just gave it inside the private workspace.
    let original = rootStat;
    // Move the original tree back, then report the identity it has there.
    // Where moves change folder IDs that is a new one, recognized by a marker
    // written into the tree in the private workspace and journaled first, so
    // an interruption can still be recognized too.
    const rollBack = async (expected) => {
      let rollbackMarker;
      if (!keepsIdentity) {
        try {
          rollbackMarker = await writeMarker(previous);
          transaction.rollbackMarker = rollbackMarker;
          transaction.phase = "rolling-back";
          await persistJournal(journal, transaction);
        } catch {
          // Without it the files still go back; only adoption is skipped.
        }
      }
      await renameDirectory(previous, root, expected);
      await syncDirectory(parent);
      let serverRoot = null,
        warning = "";
      try {
        serverRoot = await movedInto(root, rootStat, rollbackMarker);
        if (rollbackMarker) {
          if (serverRoot) {
            transaction.rolledBack = serverRoot;
            await persistJournal(journal, transaction);
          }
          await removeMarker(root, rollbackMarker);
        }
      } catch (cause) {
        if (rollbackMarker)
          warning = ` Delete ${path.join(root, rollbackMarker.name)} before starting the server. ${cause.message}`;
      }
      return { serverRoot, warning };
    };
    try {
      if (!keepsIdentity) {
        const moved = await fs.lstat(previous, EXACT);
        if (
          !moved.isDirectory() ||
          moved.isSymbolicLink() ||
          moved.dev !== rootStat.dev
        )
          throw failure(409, "The original server folder changed.");
        original = moved;
        transaction.previous = fileIdentity(moved);
        await persistJournal(journal, transaction);
      }
      await syncDirectory(parent);
      await renameDirectory(staged, root, stagedRoot);
      await syncDirectory(parent);
      // Callers adopt only the tree this transaction promoted, as it is now.
      restoredRoot = await movedInto(root, stagedRoot, marker);
      if (!restoredRoot)
        throw failure(409, "The server folder changed during restore.");
    } catch (cause) {
      let reverted;
      try {
        reverted = await rollBack(original);
      } catch (rollback) {
        preserveWorkspace = true;
        throw failure(
          409,
          `Restore could not finish or move the original files back. Your original server files are preserved at ${previous}. Restore that folder before starting the server. ${rollback.message}`,
          cause,
        );
      }
      // The caller may adopt the original tree's identity after its move back.
      throw Object.assign(
        failure(
          409,
          `Restore could not replace the server folder. Your original files were restored. Close applications using the server files and try again. ${cause.message}${reverted.warning}`,
          cause,
        ),
        { serverRoot: reverted.serverRoot },
      );
    }
    restored = true;
    if (marker) {
      // Journal the promoted identity before the marker goes, so a later
      // reconciliation can still recognize the restored tree.
      try {
        transaction.active = restoredRoot;
        transaction.phase = "replaced";
        await persistJournal(journal, transaction);
        await removeMarker(root, marker);
      } catch (cause) {
        warning = `The backup was restored, but a temporary file could not be removed from the server folder. Delete ${path.join(root, marker.name)} before starting the server. ${cause.message}`;
      }
    }
  } catch (cause) {
    restoreError =
      cause.code === "ENOSPC"
        ? failure(
            409,
            "There is not enough free space on the server's drive to safely restore this backup. Your current server files were not replaced. Free space and try again.",
            cause,
          )
        : cause;
    throw restoreError;
  } finally {
    try {
      if (!preserveWorkspace) {
        // Only this unique, verified sibling workspace is ever removed recursively.
        if (path.dirname(workspace) !== parent || workspace === root)
          throw new Error("Invalid backup restore workspace.");
        try {
          await cleanupWorkspace(workspace);
        } catch (cause) {
          if (restored)
            return {
              restoredRoot,
              warning: [
                warning,
                `The backup was restored, but temporary restore files could not be removed from ${workspace}. ${cause.message}`,
              ]
                .filter(Boolean)
                .join(" "),
            };
          if (!restoreError) throw cause;
          restoreError.message += ` Temporary restore files remain at ${workspace} because Windows or another application still has them open.`;
        }
      }
    } finally {
      releaseJournal();
    }
  }
  // Callers may adopt only the identity verified right after promotion. Do not
  // recapture a potentially externally replaced live root after cleanup.
  return { warning, restoredRoot };
}

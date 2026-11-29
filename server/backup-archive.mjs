import fs, { createWriteStream } from "node:fs";
import io from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { createGzip } from "node:zlib";
import { Header, Pax } from "tar";
import { EXACT, dateOf, sameFile } from "./file-identity.mjs";

const chunkSize = 256 * 1024;
const call = (method, ...args) =>
  new Promise((resolve, reject) =>
    fs[method](...args, (cause, result) =>
      cause ? reject(cause) : resolve(result),
    ),
  );
const cancelled = () =>
  Object.assign(new Error("Backup canceled. No backup was created."), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
const checkSignal = (signal) => {
  if (signal?.aborted) throw signal.reason ?? cancelled();
};
const changed = (filename) =>
  Object.assign(
    new Error(`The server file changed during backup: ${filename}. Try again.`),
    { status: 409, path: filename },
  );
const canonical = (filename) =>
  process.platform === "win32" ? filename.toLowerCase() : filename;

// Stats are exact (bigint). Headers get the Number values and Dates that
// Number stats would have given.
function* headers(relative, stat) {
  const directory = stat.isDirectory();
  const name = `./${relative.split(path.sep).join("/")}${directory && relative ? "/" : ""}`;
  let mode = ((Number(stat.mode) & 0o7777) | 0o600) & ~0o22;
  if (directory) mode |= (mode & 0o444) >> 2;
  const values = {
    path: name,
    type: directory ? "Directory" : "File",
    mode,
    size: directory ? 0 : Number(stat.size),
    mtime: directory ? undefined : dateOf(stat.mtimeNs),
  };
  const header = new Header(values);
  if (header.encode()) yield new Pax(values).encode();
  yield header.block;
}

export async function createBackupArchive(
  serverDir,
  destination,
  { signal, onProgress, onOutputReady } = {},
) {
  const progress = {
    phase: "scanning",
    totalBytes: 0,
    processedBytes: 0,
    totalFiles: 0,
    processedFiles: 0,
    currentFile: null,
    compressedBytes: 0,
  };
  let root = serverDir;
  let output;
  let lastProgress = 0;
  const report = (force = false) => {
    progress.compressedBytes = output?.bytesWritten ?? 0;
    if (force || Date.now() - lastProgress >= 100) {
      lastProgress = Date.now();
      onProgress?.({ ...progress });
    }
  };
  let timer;
  try {
    checkSignal(signal);
    report(true);
    root = await io.realpath(serverDir);
    // Exact stats: Number IDs can round together on Windows (file-identity.mjs).
    const rootStat = await io.lstat(serverDir, EXACT);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
      throw changed(serverDir);
    const entries = [];
    const checked = async (relative, previous) => {
      const filename = path.join(root, relative);
      const stat = await io.lstat(filename, EXACT);
      if (
        stat.isSymbolicLink() ||
        (previous && !sameFile(stat, previous)) ||
        canonical(await io.realpath(filename)) !== canonical(filename)
      )
        throw changed(filename);
      return stat;
    };
    const scan = async (relative, stat) => {
      checkSignal(signal);
      const filename = path.join(root, relative);
      if (
        stat.isSymbolicLink() ||
        (!stat.isFile() && !stat.isDirectory()) ||
        (stat.isFile() &&
          path.basename(filename).toLowerCase() === "session.lock")
      )
        return;
      await checked(relative, stat);
      entries.push({ relative, stat });
      progress.currentFile = relative || null;
      if (stat.isFile()) {
        progress.totalBytes += Number(stat.size);
        progress.totalFiles++;
      }
      report();
      if (stat.isDirectory())
        for (const name of await io.readdir(filename)) {
          checkSignal(signal);
          const child = path.join(relative, name);
          await scan(child, await io.lstat(path.join(root, child), EXACT));
        }
    };
    await scan("", rootStat);
    checkSignal(signal);
    progress.phase = "archiving";
    progress.currentFile = null;
    report(true);

    let sourceStarted = false;
    const sourceFinished = Promise.withResolvers();
    async function* source({ signal: pipelineSignal }) {
      sourceStarted = true;
      try {
        for (const { relative, stat: scanned } of entries) {
          checkSignal(pipelineSignal);
          checkSignal(signal);
          await checked("", rootStat);
          const stat = await checked(relative, scanned);
          const filename = path.join(root, relative);
          if (stat.isDirectory()) {
            yield* headers(relative, stat);
            continue;
          }
          let fd;
          try {
            fd = await call(
              "open",
              filename,
              fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
            );
            const opened = await call("fstat", fd, EXACT);
            await checked(relative, opened);
            if (!opened.isFile() || !sameFile(opened, stat))
              throw changed(filename);
            const size = Number(opened.size);
            progress.totalBytes += size - Number(scanned.size);
            progress.currentFile = relative.split(path.sep).join("/");
            report();
            yield* headers(relative, opened);
            let position = 0;
            while (position < size) {
              checkSignal(pipelineSignal);
              checkSignal(signal);
              const buffer = Buffer.allocUnsafe(
                Math.min(chunkSize, size - position),
              );
              const bytes = await call(
                "read",
                fd,
                buffer,
                0,
                buffer.length,
                position,
              );
              if (!bytes) throw changed(filename);
              position += bytes;
              progress.processedBytes += bytes;
              report();
              checkSignal(pipelineSignal);
              checkSignal(signal);
              yield buffer.subarray(0, bytes);
            }
            if ((await call("fstat", fd, EXACT)).size !== opened.size)
              throw changed(filename);
            if (size % 512) yield Buffer.alloc(512 - (size % 512));
          } catch (cause) {
            if (cause && typeof cause === "object") cause.path ??= filename;
            throw cause;
          } finally {
            if (fd !== undefined) await call("close", fd);
          }
          progress.processedFiles++;
          report();
        }
        progress.phase = "finalizing";
        progress.currentFile = null;
        report(true);
        yield Buffer.alloc(1024);
      } finally {
        sourceFinished.resolve();
      }
    }
    output = createWriteStream(destination, { flags: "wx" });
    if (onOutputReady) {
      await once(output, "open");
      await onOutputReady(await call("fstat", output.fd, EXACT));
    }
    timer = setInterval(report, 100);
    timer.unref();
    try {
      // All readers use bounded chunks and close in finally. Node's pipeline
      // handles backpressure and aborts without draining the rest of a file.
      await pipeline(source, createGzip({ level: 6 }), output, { signal });
    } finally {
      // Pipeline may reject while an asynchronous read is still completing.
      if (sourceStarted) await sourceFinished.promise;
    }
    checkSignal(signal);
    report(true);
    return {
      compression: "gzip",
      compressionLevel: 6,
      originalSize: progress.processedBytes,
    };
  } catch (cause) {
    if (signal?.aborted) throw signal.reason ?? cancelled();
    if (["EBUSY", "EACCES", "EPERM"].includes(cause.code)) {
      const relative = cause.path && path.relative(root, cause.path);
      const source =
        relative &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative);
      const file = source
        ? `read "${relative.replaceAll("\\", "/")}"`
        : "write the backup archive";
      throw Object.assign(
        new Error(
          `Could not ${file}: the file is locked or inaccessible (${cause.code}). ${source ? "Stop the server or close the program using this file, check its permissions, then try again." : "Check the backup folder's permissions and available access, then try again."} No backup was created.`,
          { cause },
        ),
        { status: 409, code: cause.code },
      );
    }
    throw cause;
  } finally {
    clearInterval(timer);
    if (output && !output.destroyed) {
      const closed = once(output, "close").catch(() => {});
      output.destroy();
      await closed;
    }
  }
}

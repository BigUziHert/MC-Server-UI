import { terminalJobs } from "./terminal-jobs.mjs";
import { createLaunchpadRecovery } from "./launchpad-transaction.mjs";
import {
  EXACT,
  dateOf,
  identityKey,
  msOf,
  sameFile,
} from "./file-identity.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createCoreProviders } from "./launchpad-providers.mjs";
import { safeInstallPath, unpackProviderZip } from "./launchpad-archives.mjs";
import { inspectBundledDependencies } from "./launchpad-bundled.mjs";
import {
  clientOnlyForgeRequirements,
  inspectForgeDependency,
  installedDependencySatisfies,
} from "./launchpad-dependency-ranges.mjs";
import { inspectInstalledMod } from "./launchpad-mod-metadata.mjs";
import { readAutoModpackSources } from "./launchpad-automodpack-sources.mjs";
import { createModRemoval } from "./launchpad-removal.mjs";
import { createModActivation } from "./launchpad-activation.mjs";
import {
  assertContentChangeStatus,
  autoModpackFolder,
  canActivateContent,
  contentFileChangeError,
  contentFilePattern,
  contentTarget,
  isContentPath,
} from "./launchpad-target.mjs";
import { categoryIds } from "../shared/launchpad-categories.mjs";
import { createLaunchpadMetadataCache } from "./launchpad-metadata-cache.mjs";
import { createLaunchpadCatalogCache } from "./launchpad-catalog-cache.mjs";
import { mapReview, parallelTransfers } from "./launchpad-transfers.mjs";
import { createInstallProgress } from "./launchpad-progress.mjs";
import { recoverJarIdentity } from "./launchpad-jar-recovery.mjs";
import { createVersionsService } from "./versions.mjs";
import { cleanInstall, prepareCleanSettings } from "./clean-install.mjs";
import { inferPackRuntime } from "./launchpad-pack-runtime.mjs";
import {
  normalizeAuthorLinks,
  projectPageUrl,
  safeProjectUrl as projectUrl,
} from "../shared/launchpad-project.mjs";
import {
  checkedProviderUrl,
  downloadVerified,
  strongestHash,
  launchpadError as error,
  providerJson,
} from "./launchpad-network.mjs";
export { providerJson };

const types = [
  "mod",
  "modpack",
  "datapack",
  "plugin",
  "resourcepack",
  "shader",
];
const sorts = new Set([
  "relevance",
  "downloads",
  "popular",
  "updated",
  "newest",
  "name",
  "featured",
  "category",
  "gameVersion",
  "author",
]);
const loaders = [
  "fabric",
  "forge",
  "neoforge",
  "quilt",
  "paper",
  "purpur",
  "spigot",
  "bukkit",
  "folia",
  "velocity",
  "waterfall",
  "bungeecord",
  "datapack",
];
const shaderLoaders = ["iris", "optifine", "canvas", "vanilla"];
const missing = (cause) => cause.code === "ENOENT" || cause.code === "ENOTDIR";
const enabled = (value) => value === true || value === "true";
const otherCatalog = (platform) =>
  platform === "modrinth"
    ? "curseforge"
    : platform === "curseforge"
      ? "modrinth"
      : null;

// A catalog's project and release IDs must always travel together.
function inCatalog(item, platform) {
  const alias = item.catalogAliases?.find(
    (value) => value.platform === platform,
  );
  return alias ? { ...item, ...alias } : item;
}

function projectFiles(items, { platform, projectId }) {
  return items
    .map((item) => inCatalog(item, platform))
    .filter(
      (item) => item.platform === platform && item.projectId === projectId,
    );
}
// Cached hashes are trusted only for this stamp of an exact (bigint) stat.
// Number stats round Windows file IDs, so a replacement could share a stamp.
const fileStamp = (stat) =>
  [identityKey(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
// Creation time tracks this local file, including manually added mods. Some
// filesystems do not expose birthtime; use their modification time as a fallback.
// Dates match those that earlier versions derived from Number stats.
const fileAddedAt = (stat) => {
  const ns = stat?.birthtimeNs > 0n ? stat.birthtimeNs : stat?.mtimeNs;
  return typeof ns === "bigint" ? new Date(msOf(ns)).toISOString() : undefined;
};
const receiptDate = (value) => {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
};
function receiptAddedAt(receipt, createdAt) {
  const original = receiptDate(receipt?.addedAt);
  if (original) return original;
  // A legacy receipt can predate the current file, for example after a restore.
  const installed = receiptDate(receipt?.installedAt);
  return installed &&
    (!createdAt || Date.parse(installed) < Date.parse(createdAt))
    ? installed
    : createdAt;
}
const unverifiedAddedAt = (candidates, createdAt) =>
  candidates.some((item) => receiptAddedAt(item, createdAt) !== createdAt)
    ? undefined
    : createdAt;
function abortable(work, signal) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    Promise.resolve(work)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}
async function parallel(items, count, work, signal) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(count, items.length) }, async () => {
      while (next < items.length && !signal?.aborted) {
        const index = next++;
        await work(items[index], index);
      }
    }),
  );
}
function requestLimiter(limit) {
  let active = 0;
  const queue = [];
  const drain = () => {
    while (active < limit && queue.length) {
      const entry = queue.shift();
      entry.signal?.removeEventListener("abort", entry.cancel);
      if (entry.signal?.aborted) {
        entry.reject(entry.signal.reason);
        continue;
      }
      active++;
      Promise.resolve()
        .then(entry.work)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          active--;
          drain();
        });
    }
  };
  return (work, signal) =>
    new Promise((resolve, reject) => {
      const entry = { work, signal, resolve, reject, cancel: null };
      entry.cancel = () => {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        reject(signal.reason);
      };
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", entry.cancel, { once: true });
      queue.push(entry);
      drain();
    });
}
async function statOrNull(target) {
  try {
    return await fs.lstat(target, EXACT);
  } catch (cause) {
    if (missing(cause)) return null;
    throw cause;
  }
}
const maxPackageFileSize = 512 * 1024 ** 2;

async function fileHash(
  target,
  algorithm = "sha512",
  signal,
  maximum = maxPackageFileSize,
) {
  return (await fileHashes(target, [algorithm], signal, maximum))[algorithm];
}
async function fileHashes(
  target,
  algorithms,
  signal,
  maximum = maxPackageFileSize,
) {
  signal?.throwIfAborted();
  const before = await fs.lstat(target, EXACT);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maximum)
    throw error(
      400,
      "Only regular files under 512 MB can be managed by Launchpad.",
    );
  const handle = await fs.open(target, "r");
  try {
    const opened = await handle.stat(EXACT);
    if (fileStamp(opened) !== fileStamp(before))
      throw error(
        409,
        "A file changed while it was being checked. Refresh and try again.",
      );
    const read = () =>
      handle.createReadStream({
        autoClose: false,
        start: 0,
        end: Math.max(0, Number(before.size) - 1),
        signal,
      });
    const hashes = new Map();
    const fingerprint = algorithms.includes("fingerprint");
    for (const algorithm of new Set(algorithms))
      if (algorithm !== "fingerprint")
        hashes.set(algorithm, createHash(algorithm));
    let length = 0;
    for await (const chunk of read()) {
      signal?.throwIfAborted();
      for (const hash of hashes.values()) hash.update(chunk);
      if (fingerprint) length += fingerprintLength(chunk);
    }
    const result = Object.fromEntries(
      [...hashes].map(([algorithm, hash]) => [algorithm, hash.digest("hex")]),
    );
    if (fingerprint) {
      // CurseForge seeds MurmurHash2 with the count of non-whitespace bytes.
      // Rewind the same handle and carry partial words across chunk boundaries.
      const murmur = createCurseFingerprint(length);
      for await (const chunk of read()) {
        signal?.throwIfAborted();
        murmur.update(chunk);
      }
      result.fingerprint = murmur.digest();
    }
    if (fileStamp(await handle.stat(EXACT)) !== fileStamp(before))
      throw error(
        409,
        "A file changed while it was being checked. Refresh and try again.",
      );
    return result;
  } finally {
    await handle.close();
  }
}
const publicVersion = (value) => ({
  id: String(value.id),
  name: value.name,
  version: value.version,
  gameVersions: value.gameVersions ?? [],
  loaders: value.loaders ?? [],
  publishedAt: value.publishedAt,
  downloadable: value.downloadable !== false,
});
// CurseForge's fingerprint is only a lookup hint. Matches below are additionally
// verified against the API's SHA-1 file hash before an update can be offered.
const fingerprintWhitespace = (byte) =>
  byte === 9 || byte === 10 || byte === 13 || byte === 32;
function fingerprintLength(bytes) {
  let length = 0;
  for (const byte of bytes) if (!fingerprintWhitespace(byte)) length++;
  return length;
}
function createCurseFingerprint(length) {
  let hash = 1 ^ length,
    value = 0,
    shift = 0;
  return {
    update(bytes) {
      for (const byte of bytes) {
        if (fingerprintWhitespace(byte)) continue;
        value |= byte << shift;
        shift += 8;
        if (shift === 32) {
          value = Math.imul(value, 0x5bd1e995);
          value ^= value >>> 24;
          hash = Math.imul(hash, 0x5bd1e995) ^ Math.imul(value, 0x5bd1e995);
          value = 0;
          shift = 0;
        }
      }
    },
    digest() {
      const tail = shift ? Math.imul(hash ^ value, 0x5bd1e995) : hash;
      const final = Math.imul(tail ^ (tail >>> 13), 0x5bd1e995);
      return (final ^ (final >>> 15)) >>> 0;
    },
  };
}
export function curseFingerprint(bytes) {
  const murmur = createCurseFingerprint(fingerprintLength(bytes));
  murmur.update(bytes);
  return murmur.digest();
}

export async function createLaunchpad(ctx) {
  const runtimeVersions =
    ctx.versionsService ?? createVersionsService(ctx.versionsOptions);
  const {
    serverDir,
    dataDir,
    safePath,
    withMinecraftMutation,
    recycle,
    restore,
    getServer,
    fetch: rawRequest = fetch,
    recoveryFetch = rawRequest,
  } = ctx;
  const withContentMutation = (work) =>
    withMinecraftMutation(work, { allowWhileRunning: true });
  const lifetime = new AbortController();
  const request = (url, init = {}) => {
    lifetime.signal.throwIfAborted();
    return rawRequest(url, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([lifetime.signal, init.signal])
        : lifetime.signal,
    });
  };
  const key = async () =>
    (await ctx.platformConfig?.get?.())?.curseforgeApiKey ?? null;
  const providers = [
    ...createCoreProviders({
      fetch: request,
      recoveryFetch,
      lifetimeSignal: lifetime.signal,
      key,
    }),
    ...(ctx.extraProviders ?? []),
  ];
  // Fleet onboarding can browse every provider before any server exists.
  // A catalog-only instance never creates staging folders or reads receipts.
  const privateRoot = ctx.catalogOnly
    ? null
    : await safePath(dataDir, "launchpad");
  if (privateRoot) await fs.mkdir(privateRoot, { recursive: true });
  const rootIdentity = privateRoot ? await fs.realpath(privateRoot) : null;
  const privatePath = async (relative) => {
    if (ctx.catalogOnly)
      throw error(400, "Choose a server before managing installed content.");
    const root = await safePath(dataDir, "launchpad");
    if ((await fs.realpath(root)) !== rootIdentity)
      throw error(
        409,
        "Launchpad storage changed. Restart the panel before continuing.",
      );
    return safePath(root, relative);
  };
  const metadataCache = ctx.catalogOnly
    ? null
    : await createLaunchpadMetadataCache({
        pathFor: privatePath,
        platforms: providers.map((provider) => provider.id),
      });
  let receipts = [];
  try {
    const saved = ctx.catalogOnly
      ? []
      : JSON.parse(
          await fs.readFile(await privatePath("installed.json"), "utf8"),
        );
    if (Array.isArray(saved)) receipts = saved;
  } catch (cause) {
    if (!missing(cause)) throw cause;
  }
  let receiptGeneration = 0,
    receiptWrites = Promise.resolve();
  const replaceReceipts = (value) => {
    receipts = value;
    receiptGeneration++;
  };
  const saveReceipts = () => {
    // Capture at enqueue time and serialize atomic replacements so a slow
    // earlier scan cannot overwrite a later installation or rollback.
    const content = JSON.stringify(receipts);
    receiptWrites = receiptWrites
      .catch(() => {})
      .then(async () => {
        const temporary = await privatePath(`${randomUUID()}.tmp`);
        try {
          await fs.writeFile(temporary, content, { flag: "wx" });
          await fs.rename(temporary, await privatePath("installed.json"));
        } finally {
          await fs.rm(temporary, { force: true });
        }
      });
    return receiptWrites;
  };
  const plans = new Map();
  const noOpReviews = new Map();
  const jobs = new Map();
  // Kept beside the job, not on it, so job snapshots stay plain data.
  const installProgress = new WeakMap();
  const previews = new Set();
  // These caches accelerate display only. Preview and installation still hash
  // destination bytes afresh before allowing any replacement.
  const fileCache = new Map(),
    hashFlights = new Map(),
    identities = new Map();
  // Alternate catalog identities and short-lived misses are memory-only and
  // keyed to the bytes. Each server retains its own installation receipts.
  const catalogLookups = new Map();
  const updateCache = new Map(),
    updateFlights = new Map(),
    updateFailures = new Map();
  const versionCache = new Map(),
    versionFlights = new Map();
  const fallbackRequest = requestLimiter(6);
  const hashRequest = requestLimiter(4);
  const inventoryFlights = new Map();
  const catalogCache = createLaunchpadCatalogCache();
  const remember = (cache, key, value) => {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > 4000) cache.delete(cache.keys().next().value);
  };
  const identityFields = (item) =>
    Object.fromEntries(
      [
        "platform",
        "projectId",
        "versionId",
        "versionName",
        "title",
        "iconUrl",
        "author",
        "authorLinks",
        "url",
        "identityMethod",
        "canonicalSha512",
        "categories",
        "mainCategory",
        "downloads",
        "follows",
        "featured",
        "updatedAt",
        "releasedAt",
        "gameVersions",
      ]
        .filter((key) => item[key] !== undefined)
        .map((key) => [key, item[key]]),
    );
  const updateKey = (input, item) =>
    JSON.stringify([
      input.target,
      input.type,
      input.type === "modpack" ? "" : input.gameVersion,
      input.type === "modpack" ? "" : input.loader,
      item.platform,
      item.projectId,
      item.versionId,
      item.sha512,
      item.canonicalSha512,
    ]);
  let active = null,
    activeController = null,
    preparingInstall = false,
    lastJob = null,
    closing = false,
    versionsCache = null,
    versionsCachedAt = 0;
  const terminal = ctx.catalogOnly
    ? null
    : await terminalJobs(await privatePath("last-job.json"));
  if (terminal?.get()) {
    const job = { ...terminal.get(), retryable: false };
    jobs.set(job.id, job);
    lastJob = job.id;
  }
  const recovery = ctx.catalogOnly
    ? null
    : await createLaunchpadRecovery({
        privatePath,
        serverDir,
        safePath,
        applyConfiguration: ctx.applyConfiguration,
        getConfiguration: ctx.getConfiguration,
      });
  let recoveryRequired = false;
  async function reconcileInstallation({ publish = true } = {}) {
    const pending = recovery?.get();
    if (!pending) return { ok: true };
    let result, issue;
    try {
      result = await recovery.reconcile();
      if (!result.committed) {
        replaceReceipts(result.record.receipts);
        await saveReceipts();
      }
    } catch (cause) {
      issue = cause;
    }
    recoveryRequired = Boolean(issue);
    recovery?.release();
    const job = {
      ...pending.job,
      status: result?.committed ? "completed" : "failed",
      recoveryRequired,
      cancellable: false,
      retryable: false,
      message: issue
        ? `Interrupted installation needs recovery. ${issue.message}`
        : result.committed
          ? "Installation completed before the panel stopped."
          : "The interrupted installation was rolled back. Previous server files were restored, along with their settings.",
      ...(issue
        ? { retainedRecoveryPath: await privatePath(pending.directory) }
        : {}),
      finishedAt: new Date().toISOString(),
    };
    if (job.status === "failed") job.error = job.message;
    if (publish) {
      jobs.set(job.id, job);
      lastJob = job.id;
      await terminal.save(job);
    }
    if (!issue) await recovery.clear();
    return { ok: !issue, job };
  }
  await reconcileInstallation();
  const backgroundChecks = new Map();
  const publicJob = (job) => ({
    ...job,
    ...(job?.retryable
      ? {
          retryable: Boolean(
            plans.has(job.planId) && Date.parse(job.expiresAt) > Date.now(),
          ),
        }
      : {}),
  });
  let reportedBusy = false;
  const notifyBusy = () => {
    const busy = Boolean(
      active || preparingInstall || removal.busy || activation.busy,
    );
    if (busy !== reportedBusy) {
      reportedBusy = busy;
      ctx.onBusyChange?.(busy);
    }
  };
  const removal = createModRemoval({
    serverDir,
    safePath,
    fileHash,
    fileStamp,
    getServer,
    recycle,
    restore,
    withContentMutation,
    signal: lifetime.signal,
    isBusy: () => Boolean(active || preparingInstall || activation.busy),
    isRecoveryRequired: () => recoveryRequired,
    onBusyChange: notifyBusy,
    async onRemoved(paths, type) {
      const removed = new Set(paths);
      const previous = receipts;
      replaceReceipts(receipts.filter((item) => !removed.has(item.path)));
      try {
        await saveReceipts();
      } catch (cause) {
        replaceReceipts(previous);
        throw cause;
      }
      backgroundChecks.clear();
      for (const relative of paths) {
        const removedHash =
          fileCache.get(relative)?.sha512 ??
          previous.find((item) => item.path === relative)?.sha512;
        fileCache.delete(relative);
        if (removedHash)
          for (const [key] of updateCache)
            if (JSON.parse(key).at(-1) === removedHash) updateCache.delete(key);
      }
      for (const relative of paths)
        try {
          await ctx.audit?.(
            `${{ mod: "Mod", plugin: "Plugin", datapack: "Datapack" }[type]} deleted`,
            `${relative} moved to Recycle Bin.`,
          );
        } catch {
          // Audit storage failure must not undo a completed, recoverable removal.
        }
    },
  });
  const activation = createModActivation({
    serverDir,
    safePath,
    async addedAt(relative, source, stat) {
      const createdAt = fileAddedAt(stat);
      const candidates = receipts.filter((item) => item.path === relative);
      if (unverifiedAddedAt(candidates, createdAt) !== undefined)
        return createdAt;
      const stamp = fileStamp(stat);
      const cached = fileCache.get(relative);
      const sha512 =
        cached?.stamp === stamp
          ? cached.sha512
          : await fileHash(source, "sha512", lifetime.signal);
      if (fileStamp(await fs.lstat(source, EXACT)) !== stamp)
        throw error(
          409,
          "The mod changed while its active state was being checked. Refresh and try again.",
        );
      return receiptAddedAt(
        candidates.find((item) => item.sha512 === sha512),
        createdAt,
      );
    },
    getServer,
    withContentMutation,
    signal: lifetime.signal,
    isBusy: () => Boolean(active || preparingInstall || removal.busy),
    isRecoveryRequired: () => recoveryRequired,
    onBusyChange: notifyBusy,
    async onChanged(previousPath, nextPath, isActive) {
      const previous = receipts;
      replaceReceipts(
        receipts.map((item) =>
          item.path === previousPath ? { ...item, path: nextPath } : item,
        ),
      );
      try {
        await saveReceipts();
      } catch (cause) {
        replaceReceipts(previous);
        throw cause;
      }
      fileCache.delete(previousPath);
      fileCache.delete(nextPath);
      backgroundChecks.clear();
      removal.invalidate();
      try {
        await ctx.audit?.(
          isActive ? "Mod enabled" : "Mod disabled",
          `${previousPath} renamed to ${nextPath}.`,
        );
      } catch {
        // An audit storage failure must not undo a completed state change.
      }
    },
  });
  const provider = async (platform) => {
    const found = providers.find((value) => value.id === platform);
    if (!found || found.available === false)
      throw error(
        400,
        found?.reason ?? "Choose an available Launchpad provider.",
      );
    if (found.requiresKey && !(await key()))
      throw error(
        400,
        "Add your CurseForge API key in Launchpad settings first.",
      );
    return found;
  };
  function selection(input = {}, strict = false) {
    if (!types.includes(input.type))
      throw error(400, "Choose a supported Launchpad content type.");
    const target = contentTarget(input);
    const gameVersion =
      typeof input.gameVersion === "string" ? input.gameVersion.trim() : "";
    const loader =
      input.type === "resourcepack"
        ? ""
        : input.type === "datapack"
          ? "datapack"
          : typeof input.loader === "string"
            ? input.loader.toLowerCase()
            : "";
    if (
      (gameVersion && !/^[A-Za-z0-9._+-]{1,40}$/.test(gameVersion)) ||
      (loader &&
        !(input.type === "shader" ? shaderLoaders : loaders).includes(loader))
    )
      throw error(400, "Choose a valid Minecraft version and loader.");
    if (
      loader &&
      input.type === "mod" &&
      !["forge", "neoforge", "fabric", "quilt"].includes(loader)
    )
      throw error(
        400,
        "Mods require Forge, NeoForge, Fabric, or Quilt. Use the Plugins tab for Paper, Spigot, and other plugin servers.",
      );
    if (
      loader &&
      input.type === "plugin" &&
      ["forge", "neoforge", "fabric", "quilt", "datapack"].includes(loader)
    )
      throw error(
        400,
        "Plugins require a compatible plugin server such as Paper or Spigot. Use the Mods tab for mod loaders.",
      );
    if (
      strict &&
      (!gameVersion ||
        (!loader && !["resourcepack", "shader"].includes(input.type)))
    )
      throw error(
        400,
        "Choose the target Minecraft version and loader before reviewing an install.",
      );
    const query =
      typeof input.query === "string" ? input.query.trim().slice(0, 200) : "";
    const offset = Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.max(0, Number(input.offset) || 0),
    );
    const limit = Math.min(100, Math.max(1, Number(input.limit) || 20));
    return {
      ...input,
      target,
      signal:
        input.signal instanceof AbortSignal
          ? AbortSignal.any([lifetime.signal, input.signal])
          : lifetime.signal,
      gameVersion,
      loader,
      query,
      offset: Math.floor(offset),
      limit: Math.floor(limit),
    };
  }
  async function assertCompatibility(input) {
    const current = await getServer();
    if (input.type === "modpack") return current;
    if (current.gameVersion && current.gameVersion !== input.gameVersion)
      throw error(
        409,
        `This server uses Minecraft ${current.gameVersion}. Select that version or change the server version first.`,
      );
    if (
      !["datapack", "resourcepack", "shader"].includes(input.type) &&
      current.loader &&
      current.loader !== input.loader
    )
      throw error(
        409,
        `This server uses ${current.loader}. Choose its compatible loader or change the server runtime first.`,
      );
    return current;
  }
  async function assertPackRuntime(required) {
    if (!required) return;
    const current = await getServer();
    if (
      required.gameVersion &&
      current.gameVersion &&
      required.gameVersion !== current.gameVersion
    )
      throw error(
        409,
        `This pack requires Minecraft ${required.gameVersion}. Install the matching runtime in Versions first.`,
      );
    if (required.loader && current.loader && required.loader !== current.loader)
      throw error(
        409,
        `This pack requires ${required.loader}. Install the matching runtime in Versions first.`,
      );
    const actual =
      current.loaderVersion ??
      (current.loader === "neoforge"
        ? current.version
        : current.loader === "forge"
          ? current.version?.replace(/^1\.\d+(?:\.\d+)?-/, "")
          : null);
    if (
      required.loaderVersion &&
      actual &&
      actual !== "Unknown" &&
      actual !== required.loaderVersion
    )
      throw error(
        409,
        `This pack requires ${required.loader} ${required.loaderVersion}; the configured loader is ${actual}. Install the required loader build in Versions first.`,
      );
  }
  async function resolvePackRuntime(required, input) {
    if (!required?.loader || !required?.gameVersion || !required?.loaderVersion)
      throw error(
        400,
        "This pack does not declare an exact server runtime. Choose a pack release with complete loader metadata.",
      );
    if (
      required.loader !== input.loader ||
      required.gameVersion !== input.gameVersion
    )
      throw error(
        400,
        "The pack runtime does not match the selected Minecraft version and loader.",
      );
    const listing = await runtimeVersions.builds(
      required.loader,
      required.gameVersion,
    );
    const build = listing.builds.find(
      (item) =>
        item.id === required.loaderVersion ||
        item.id === `${required.gameVersion}-${required.loaderVersion}`,
    );
    if (!build)
      throw error(
        400,
        "The pack's required loader build is unavailable from its official catalog. No server files were changed.",
      );
    return {
      provider: required.loader,
      version: required.gameVersion,
      build: build.id,
      software: listing.provider?.name ?? required.loader,
    };
  }
  async function destination(type, target) {
    const autoFolder = autoModpackFolder({ type, target });
    if (autoFolder) return autoFolder;
    if (type === "mod") return "mods";
    if (type === "plugin") return "plugins";
    if (type === "datapack")
      return `${safeInstallPath((await getServer()).world || "world")}/datapacks`;
    return "";
  }
  async function protectedPackPath(name) {
    const lower = name.toLowerCase();
    const startupFiles = [
      "user_jvm_args.txt",
      "run.bat",
      "run.cmd",
      "run.sh",
      "start.bat",
      "start.cmd",
      "start.sh",
      "server.jar",
      "fabric-server-launcher.properties",
      "quilt-server-launcher.properties",
    ]
      .filter(Boolean)
      .map((value) => value.toLowerCase());
    if (startupFiles.includes(lower) || lower.startsWith("libraries/"))
      return true;
    return lower === "eula.txt";
  }
  async function snapshotInventory(type, signal = lifetime.signal, target) {
    if (type === "modpack") return null;
    const folder = await destination(type, target);
    const directory = await safePath(serverDir, folder);
    const entries = await fs.readdir(directory).catch((cause) => {
      if (missing(cause)) return [];
      throw cause;
    });
    const packages = entries
      .filter((name) => contentFilePattern({ type, target }).test(name))
      .sort();
    if (packages.length > 1000)
      throw error(
        400,
        "This folder has over 1,000 packages. Use File Manager to narrow the installed collection.",
      );
    const rows = await mapReview(
      packages,
      async (name) => {
        signal.throwIfAborted();
        const stat = await statOrNull(
          await safePath(serverDir, `${folder}/${name}`),
        );
        return [name, stat ? fileStamp(stat) : null];
      },
      signal,
      16,
    );
    return JSON.stringify([folder, rows]);
  }
  async function assertReviewedInventory(plan, signal = lifetime.signal) {
    const current = await snapshotInventory(
      plan.input.type,
      signal,
      plan.input.target,
    );
    if (current !== plan.inventorySnapshot) {
      const [folder, entries] = JSON.parse(current);
      const [reviewedFolder, reviewedEntries] = JSON.parse(
        plan.inventorySnapshot,
      );
      const before = new Map(reviewedEntries),
        after = new Map(entries);
      const changed = [...new Set([...before.keys(), ...after.keys()])].find(
        (name) => before.get(name) !== after.get(name),
      );
      throw error(
        409,
        `${folder === reviewedFolder && changed ? `${folder}/${changed}` : "Installed content"} changed since review. Refresh installed files and review the installation again.`,
      );
    }
    if (plan.clientReview)
      await assertReviewedInventory(plan.clientReview, signal);
    if (plan.reusedDependencies?.length) {
      await assertReviewedInventory(
        {
          input: { type: "mod", target: "server" },
          inventorySnapshot: plan.sharedInventorySnapshot,
        },
        signal,
      );
      const sources = await readAutoModpackSources({
        serverDir,
        safePath,
        signal,
      });
      if (sources.snapshot !== plan.sharedSourcesSnapshot)
        throw error(
          409,
          "AutoModpack's pack rules changed since review. Review the installation again.",
        );
      for (const item of plan.reusedDependencies) {
        signal.throwIfAborted();
        if (
          (await fileHash(await safePath(serverDir, item.path))) !== item.sha512
        )
          throw error(
            409,
            `${item.path} changed since review. Review the installation again.`,
          );
      }
    }
  }
  async function scan(
    type,
    signal = lifetime.signal,
    warnings = [],
    {
      isolated = false,
      quick = false,
      contentScope = "server",
      prune = !isolated,
    } = {},
  ) {
    signal.throwIfAborted();
    if (type === "modpack") return [];
    const relative = await destination(type, contentScope);
    const directory = await safePath(serverDir, relative);
    const entries = await fs
      .readdir(directory, { withFileTypes: true })
      .catch((cause) => {
        if (missing(cause)) return [];
        throw cause;
      });
    const files = entries.filter(
      (entry) =>
        entry.isFile() &&
        !entry.isSymbolicLink() &&
        contentFilePattern({ type, target: contentScope }).test(entry.name),
    );
    if (files.length > 1000)
      throw error(
        400,
        "This folder has over 1,000 packages. Use File Manager to narrow the installed collection.",
      );
    const rows = new Array(files.length),
      confirmedFiles = new Set(),
      receiptsByPath = Map.groupBy(receipts, (receipt) => receipt.path);
    await parallel(
      files,
      4,
      async (file, index) => {
        signal.throwIfAborted();
        let relativePath = `${relative}/${file.name}`;
        let target, stat, sha512;
        try {
          relativePath = `${relative}/${safeInstallPath(file.name)}`;
          target = await safePath(serverDir, relativePath);
          stat = await fs.lstat(target, EXACT);
          if (!stat.isFile() || stat.isSymbolicLink()) return;
          confirmedFiles.add(relativePath);
          const stamp = fileStamp(stat);
          const cached = fileCache.get(relativePath);
          if (cached?.stamp === stamp) sha512 = cached.sha512;
          else if (quick) {
            // Filename-only display may precede verification, but never reuse a
            // receipt or identity for bytes whose current stamp has not been hashed.
            fileCache.delete(relativePath);
          } else if (isolated) {
            sha512 = await fileHash(target, "sha512", signal);
            signal.throwIfAborted();
            if (fileStamp(await fs.lstat(target, EXACT)) !== stamp)
              throw error(
                409,
                `${file.name} changed while it was being checked. Refresh and try again.`,
              );
            remember(fileCache, relativePath, { stamp, sha512 });
          } else {
            const flightKey = `${relativePath}:${stamp}`;
            let task = hashFlights.get(flightKey);
            if (!task) {
              task = hashRequest(
                () => fileHash(target, "sha512", lifetime.signal),
                lifetime.signal,
              ).then(async (hash) => {
                if (fileStamp(await fs.lstat(target, EXACT)) !== stamp)
                  throw error(
                    409,
                    `${file.name} changed while it was being checked. Refresh and try again.`,
                  );
                remember(fileCache, relativePath, { stamp, sha512: hash });
                return hash;
              });
              hashFlights.set(flightKey, task);
              void task.then(
                () => hashFlights.delete(flightKey),
                () => hashFlights.delete(flightKey),
              );
            }
            sha512 = await abortable(task, signal);
          }
        } catch (cause) {
          signal.throwIfAborted();
          // A just-updated/deleted JAR can disappear between readdir and stat.
          if (missing(cause)) return;
          fileCache.delete(relativePath);
          warnings.push(`${file.name} could not be read: ${cause.message}`);
          rows[index] = {
            path: relativePath,
            name: file.name,
            size: stat ? Number(stat.size) : 0,
            platform: null,
            ...(canActivateContent({ type, target: contentScope })
              ? { active: !/\.disabled$/i.test(file.name) }
              : {}),
            modifiedAt: stat ? dateOf(stat.mtimeNs).toISOString() : undefined,
            addedAt: unverifiedAddedAt(
              receiptsByPath.get(relativePath) ?? [],
              fileAddedAt(stat),
            ),
          };
          return;
        }
        const candidates = receiptsByPath.get(relativePath) ?? [];
        const receipt = sha512
          ? candidates.find((item) => item.sha512 === sha512)
          : undefined;
        const createdAt = fileAddedAt(stat);
        const cachedIdentity =
          identities.get(sha512)?.value ??
          // A later explicit installation may choose another provider for the
          // same bytes. Persisted inferred metadata cannot replace its receipt.
          (sha512 &&
          !(receipt?.platform && receipt.projectId && receipt.versionId)
            ? metadataCache?.identity(sha512)
            : undefined);
        const known =
          receipt?.platform && cachedIdentity?.platform !== receipt.platform
            ? undefined
            : cachedIdentity;
        const other = otherCatalog(known?.platform ?? receipt?.platform);
        const alias =
          other && catalogLookups.get(`${other}:${sha512}`)?.identity;
        rows[index] = {
          path: relativePath,
          name: file.name,
          size: Number(stat.size),
          sha512,
          platform: null,
          ...Object.fromEntries(
            Object.entries(receipt ?? {}).filter(
              ([key, value]) => key !== "catalogAliases" && value != null,
            ),
          ),
          ...(known?.platform ? known : {}),
          ...(alias ? { catalogAliases: [alias] } : {}),
          ...(canActivateContent({ type, target: contentScope })
            ? { active: !/\.disabled$/i.test(file.name) }
            : {}),
          modifiedAt: dateOf(stat.mtimeNs).toISOString(),
          // Cold quick scans never read bytes. Defer a historical date until
          // the full scan verifies that its receipt still belongs to this file.
          addedAt: sha512
            ? receiptAddedAt(receipt, createdAt)
            : unverifiedAddedAt(candidates, createdAt),
        };
      },
      signal,
    );
    signal.throwIfAborted();
    // The regular inventory owns receipt cleanup. A lookup for another tab or
    // a bounded restore preview only needs to identify the files it scanned.
    if (prune) await pruneReceipts(confirmedFiles);
    return rows.filter(Boolean);
  }
  async function pruneReceipts(confirmedFiles = new Set()) {
    const mutating = () =>
      closing ||
      active ||
      preparingInstall ||
      removal.busy ||
      activation.busy ||
      ctx.isContentMutationActive?.();
    if (mutating()) return;
    const snapshot = receipts,
      generation = receiptGeneration,
      retained = [];
    for (const item of snapshot) {
      if (item.pack || confirmedFiles.has(item.path)) {
        retained.push(item);
        continue;
      }
      try {
        if ((await fs.lstat(await safePath(serverDir, item.path))).isFile())
          retained.push(item);
      } catch (cause) {
        if (!missing(cause)) retained.push(item);
      }
    }
    // A transaction can start and finish while lstat awaits. Checking only the
    // current busy flag misses that schedule; the generation protects it too.
    if (mutating() || generation !== receiptGeneration || snapshot !== receipts)
      return;
    if (retained.length !== snapshot.length) {
      replaceReceipts(retained);
      const savedGeneration = receiptGeneration;
      try {
        await saveReceipts();
      } catch (cause) {
        if (receiptGeneration === savedGeneration) replaceReceipts(snapshot);
        throw cause;
      }
    }
  }
  async function enrichProjectMetadata(
    items,
    warnings,
    signal = lifetime.signal,
    urlField = "url",
    cacheGeneration = metadataCache?.generation,
    contentType = "mod",
  ) {
    const apply = (item, project) => {
      if (typeof project?.title === "string" && project.title.trim())
        item.title = project.title;
      if (project?.iconUrl) item.iconUrl = project.iconUrl;
      if (projectUrl(project?.url)) item[urlField] = projectUrl(project.url);
      if (typeof project?.author === "string" && project.author.trim())
        item.author = project.author;
      const authorLinks = normalizeAuthorLinks(project?.authorLinks);
      if (authorLinks) item.authorLinks = authorLinks;
      for (const field of [
        "categories",
        "mainCategory",
        "downloads",
        "follows",
        "featured",
        "updatedAt",
        "releasedAt",
        "gameVersions",
      ])
        if (project?.[field] !== undefined) item[field] = project[field];
    };
    for (const item of items) {
      const url = projectPageUrl({ ...item, url: item[urlField] });
      if (url) item[urlField] = url;
    }
    await Promise.all(
      providers.map(async (found) => {
        if (!found.projectMetadata) return;
        const known = items
          .filter((item) => item.platform === found.id && item.projectId)
          .filter((item) => {
            const cached = metadataCache?.project(
              found.id,
              String(item.projectId),
            );
            if (cached) apply(item, cached.value);
            return (
              !cached?.checkedAt ||
              cached.checkedAt + 10 * 60_000 <= Date.now() ||
              (cached.value.author && !cached.value.authorLinks)
            );
          });
        if (!known.length) return;
        try {
          const result = await abortable(
            found.projectMetadata(
              known.map((item) => item.projectId),
              { type: contentType },
            ),
            signal,
          );
          signal.throwIfAborted();
          const projects = new Map(
            result.projects.map((project) => [String(project.id), project]),
          );
          for (const item of known) {
            const project = projects.get(String(item.projectId));
            apply(item, project);
            if (project)
              metadataCache?.rememberProject(
                found.id,
                String(item.projectId),
                project,
                // A partial metadata failure must remain eligible for the
                // provider's retry policy (for example a missing team author).
                result.warnings.length ? 0 : Date.now(),
                cacheGeneration,
              );
          }
          warnings.push(
            ...result.warnings.map(
              (warning) => `${found.name} project details: ${warning}`,
            ),
          );
        } catch (cause) {
          warnings.push(`${found.name} project details: ${cause.message}`);
        }
      }),
    );
  }
  function restoreCachedUpdate(input, item) {
    const cached = updateCache.get(updateKey(input, item));
    // Keep the last verified update visible even if its recheck fails.
    if (cached?.value) item.update = cached.value;
    else delete item.update;
    item.updateCheck =
      !enabled(input.refresh) && cached?.expiresAt > Date.now()
        ? cached.unlisted
          ? "unlisted"
          : "checked"
        : "pending";
    if (item.updateCheck === "unlisted") item.updateIssue = cached.unlisted;
    else delete item.updateIssue;
  }
  function applyCatalogUpdate(item, attempts) {
    const offers = attempts
      .filter((attempt) => attempt.update)
      .sort(
        (a, b) =>
          Date.parse(b.update.publishedAt) - Date.parse(a.update.publishedAt),
      );
    // Attempts start with the recorded catalog, so it wins equal dates.
    const result =
      offers.find((attempt) => attempt.updateCheck === "checked") ??
      attempts.find((attempt) => attempt.updateCheck === "checked") ??
      attempts.find((attempt) => attempt.updateCheck === "unlisted") ??
      offers[0] ??
      attempts[0];
    item.updateCheck = result.updateCheck;
    if (result.updateIssue) item.updateIssue = result.updateIssue;
    else delete item.updateIssue;
    if (result.update) item.update = result.update;
    else delete item.update;
    if (result.platform !== item.platform)
      item.updateSource = {
        platform: result.platform,
        projectId: result.projectId,
        versionId: result.versionId,
      };
    else delete item.updateSource;
  }
  function restoreCatalogUpdates(input, item, aliases) {
    if (!aliases.length) {
      delete item.updateSource;
      restoreCachedUpdate(input, item);
      return [item];
    }
    const attempts = [
      { ...item },
      ...aliases.map((alias) => ({ ...item, ...alias })),
    ];
    for (const attempt of attempts) restoreCachedUpdate(input, attempt);
    applyCatalogUpdate(item, attempts);
    if (attempts.some((attempt) => attempt.updateCheck === "pending")) {
      item.updateCheck = "pending";
      delete item.updateIssue;
    }
    return attempts;
  }
  async function checkUpdates(input, items, warnings) {
    if (
      input.type !== "modpack" &&
      (!input.gameVersion ||
        (!input.loader && !["resourcepack", "shader"].includes(input.type)))
    ) {
      warnings.push(
        "Choose this server's Minecraft version and loader above to check for updates.",
      );
      return;
    }
    const cooldownFor = (found, item) => {
      const provider = updateFailures.get(found.id);
      return provider?.until > Date.now()
        ? provider
        : updateFailures.get(`${found.id}:${item?.projectId}`);
    };
    const cooldownMessage = (cooldown) =>
      `${cooldown.message} Retry in ${Math.max(1, Math.ceil((cooldown.until - Date.now()) / 1000))} seconds.`;
    const fail = (found, cause, warnings, item) => {
      if (cause.cachedUpdateFailure) {
        warnings.push(cause.message);
        return;
      }
      const message = `${found.name} update checks: ${cause.message}`;
      warnings.push(message);
      if (
        cause.status !== 404 &&
        !input.signal?.aborted &&
        !["AbortError", "TimeoutError"].includes(cause.name) &&
        (cause.status === 429 || item)
      )
        updateFailures.set(
          cause.status === 429 ? found.id : `${found.id}:${item.projectId}`,
          {
            message,
            until: Math.max(
              updateFailures.get(
                cause.status === 429
                  ? found.id
                  : `${found.id}:${item.projectId}`,
              )?.until ?? 0,
              Date.now() +
                Math.max(
                  cause.status === 429 ? 60_000 : 30_000,
                  Number.isFinite(cause.retryAfterMs) ? cause.retryAfterMs : 0,
                ),
            ),
          },
        );
    };
    const apply = (item, value, unlisted) => {
      if (value) item.update = value;
      else delete item.update;
      item.updateCheck = unlisted ? "unlisted" : "checked";
      if (unlisted) item.updateIssue = unlisted;
      else delete item.updateIssue;
    };
    const alternateProviders = new Set();
    for (const found of providers) {
      if (
        found.available !== false &&
        found.types.includes(input.type) &&
        items.some((item) =>
          item.catalogAliases?.some((alias) => alias.platform === found.id),
        ) &&
        (!found.requiresKey || (await key()))
      )
        alternateProviders.add(found.id);
    }
    const origins = new Map();
    const alternatives = new Map();
    const attempts = items.flatMap((item) => {
      const aliases = (item.catalogAliases ?? []).filter(
        (alias) =>
          alternateProviders.has(alias.platform) &&
          alias.platform !== item.platform &&
          alias.projectId &&
          alias.versionId,
      );
      if (!aliases.length) {
        if (item.catalogAliases?.length) restoreCatalogUpdates(input, item, []);
        return [item];
      }
      const checks = restoreCatalogUpdates(input, item, aliases);
      for (const check of checks) origins.set(check, item);
      alternatives.set(item, checks);
      return checks;
    });
    const reports = await Promise.all(
      providers.map(async (found) => {
        const warnings = [];
        const known = attempts.filter(
          (item) => item.platform === found.id && item.projectId,
        );
        if (!known.length) return;
        if (enabled(input.refresh)) {
          for (const key of updateFailures.keys())
            if (key.startsWith(`${found.id}:`)) updateFailures.delete(key);
        }
        const pending = [],
          missing = [];
        for (const item of known) {
          const key = updateKey(input, item),
            cached = updateCache.get(key);
          if (cached?.value) item.update = cached.value;
          if (!enabled(input.refresh) && cached?.expiresAt > Date.now())
            apply(item, cached.value, cached.unlisted);
          else {
            item.updateCheck = "pending";
            if (updateFlights.has(key))
              pending.push({ item, work: updateFlights.get(key) });
            else missing.push(item);
          }
        }
        const cooldown = updateFailures.get(found.id);
        if (cooldown?.until > Date.now()) {
          if (missing.length) warnings.push(cooldownMessage(cooldown));
          for (const item of missing) {
            item.updateIssue = cooldownMessage(cooldown);
            item.updateCheck = "unavailable";
          }
        } else if (
          missing.length &&
          found.updates &&
          input.type !== "modpack"
        ) {
          const providerHash = (item) =>
            found.id === "modrinth" &&
            ["jar-timestamps", "jar-contents"].includes(item.identityMethod)
              ? item.canonicalSha512
              : item.sha512;
          const work = (async () => {
            const checked = new Map();
            const cacheGeneration = metadataCache?.generation;
            let accepting = true;
            const accept = (result) => {
              if (
                !accepting ||
                input.signal?.aborted ||
                cacheGeneration !== metadataCache?.generation ||
                !result ||
                (typeof result.updates !== "object" &&
                  typeof result.unlisted !== "object")
              )
                return;
              for (const item of missing) {
                const key = updateKey(input, item);
                if (checked.has(key)) continue;
                const hash = providerHash(item);
                const hasUpdate =
                  result.updates && Object.hasOwn(result.updates, hash);
                const unlisted =
                  !hasUpdate &&
                  result.unlisted &&
                  Object.hasOwn(result.unlisted, hash) &&
                  typeof result.unlisted[hash] === "string"
                    ? result.unlisted[hash]
                    : undefined;
                if (!hasUpdate && !unlisted) continue;
                const value = hasUpdate ? result.updates[hash] : null;
                const normalized = value ? publicVersion(value) : null;
                const outcome = { value: normalized, unlisted };
                remember(updateCache, key, {
                  ...outcome,
                  expiresAt: Date.now() + 5 * 60_000,
                });
                checked.set(key, outcome);
                apply(item, normalized, unlisted);
              }
            };
            try {
              const result = await abortable(
                found.updates(
                  { ...input, onProgress: accept },
                  missing.map((item) => ({
                    ...item,
                    sha512: providerHash(item),
                  })),
                ),
                input.signal,
              );
              warnings.push(...(result.warnings ?? []));
              accept(result);
              return {
                checked,
                issues: result.issues,
                issue: result.warnings?.join(" "),
              };
            } catch (cause) {
              fail(found, cause, warnings);
              return { checked, issue: cause.message };
            } finally {
              accepting = false;
            }
          })();
          for (const item of missing) {
            const key = updateKey(input, item);
            const value = work.then((result) =>
              result.checked?.has(key)
                ? result.checked.get(key)
                : {
                    issue: result.issues?.[providerHash(item)] ?? result.issue,
                  },
            );
            updateFlights.set(key, value);
            void value.then(
              () => updateFlights.delete(key),
              () => updateFlights.delete(key),
            );
            pending.push({ item, work: value });
          }
        } else {
          await parallel(
            missing,
            6,
            async (item) => {
              const cooldown = cooldownFor(found, item);
              if (cooldown?.until > Date.now()) {
                warnings.push(cooldownMessage(cooldown));
                item.updateIssue = cooldownMessage(cooldown);
                item.updateCheck = "unavailable";
                return;
              }
              const key = updateKey(input, item);
              let work = updateFlights.get(key);
              if (!work) {
                work = (async () => {
                  try {
                    const versionKey = JSON.stringify([
                      found.id,
                      input.target,
                      input.type,
                      input.gameVersion,
                      input.loader,
                      item.projectId,
                    ]);
                    let cached = versionCache.get(versionKey);
                    if (
                      enabled(input.refresh) ||
                      !(cached?.expiresAt > Date.now())
                    ) {
                      let versionWork = versionFlights.get(versionKey);
                      if (!versionWork) {
                        versionWork = fallbackRequest(() => {
                          const cooldown = cooldownFor(found, item);
                          if (cooldown?.until > Date.now())
                            throw Object.assign(
                              new Error(cooldownMessage(cooldown)),
                              {
                                cachedUpdateFailure: true,
                              },
                            );
                          const signal = AbortSignal.any([
                            input.signal,
                            AbortSignal.timeout(8000),
                          ]);
                          return abortable(
                            found.versions({
                              ...input,
                              projectId: item.projectId,
                              signal,
                            }),
                            signal,
                          );
                        }, input.signal).then((versions) => {
                          const entry = {
                            versions,
                            expiresAt: Date.now() + 5 * 60_000,
                          };
                          remember(versionCache, versionKey, entry);
                          return entry;
                        });
                        versionFlights.set(versionKey, versionWork);
                        void versionWork.then(
                          () => versionFlights.delete(versionKey),
                          () => versionFlights.delete(versionKey),
                        );
                      }
                      cached = await abortable(versionWork, input.signal);
                    }
                    const versions = cached.versions
                      .filter((value) => value.downloadable !== false)
                      .sort((a, b) =>
                        (b.publishedAt ?? "").localeCompare(
                          a.publishedAt ?? "",
                        ),
                      );
                    let current = cached.versions.find(
                      (value) => String(value.id) === item.versionId,
                    );
                    const newest = versions[0];
                    if (!current && found.installedVersion) {
                      const installedKey = JSON.stringify([
                        found.id,
                        input.target,
                        input.type,
                        "installed",
                        item.projectId,
                        item.versionId,
                      ]);
                      let installed = versionCache.get(installedKey);
                      if (!(installed?.expiresAt > Date.now())) {
                        const signal = AbortSignal.any([
                          input.signal,
                          AbortSignal.timeout(8000),
                        ]);
                        installed = {
                          value: await fallbackRequest(
                            () =>
                              abortable(
                                found.installedVersion({
                                  ...input,
                                  projectId: item.projectId,
                                  versionId: item.versionId,
                                  signal,
                                }),
                                signal,
                              ),
                            signal,
                          ),
                          expiresAt: Date.now() + 5 * 60_000,
                        };
                        remember(versionCache, installedKey, installed);
                      }
                      current = installed.value;
                    }
                    if (!newest || !current)
                      throw error(
                        404,
                        !newest
                          ? "No compatible downloadable releases were returned. Update status could not be checked."
                          : "The installed release was not found in the compatible catalog. Update status could not be checked.",
                      );
                    const latestDate = Date.parse(newest.publishedAt),
                      currentDate = Date.parse(current.publishedAt);
                    if (
                      String(newest.id) !== item.versionId &&
                      (!Number.isFinite(latestDate) ||
                        !Number.isFinite(currentDate))
                    )
                      throw error(
                        409,
                        "The release dates could not be verified. Update status could not be checked.",
                      );
                    const value =
                      String(newest.id) !== item.versionId &&
                      latestDate > currentDate
                        ? publicVersion(newest)
                        : null;
                    remember(updateCache, key, {
                      value,
                      expiresAt: Date.now() + 5 * 60_000,
                    });
                    return { value };
                  } catch (cause) {
                    fail(found, cause, warnings, item);
                    return { issue: cause.message };
                  }
                })();
                updateFlights.set(key, work);
                void work.then(
                  () => updateFlights.delete(key),
                  () => updateFlights.delete(key),
                );
              }
              pending.push({ item, work });
              const result = await work;
              if (result && Object.hasOwn(result, "value"))
                apply(item, result.value, result.unlisted);
              else {
                item.updateCheck = "unavailable";
                if (result?.issue) item.updateIssue = result.issue;
              }
            },
            input.signal,
          );
        }
        await Promise.all(
          pending.map(async ({ item, work }) => {
            const result = await abortable(work, input.signal);
            if (result && Object.hasOwn(result, "value"))
              apply(item, result.value, result.unlisted);
            else {
              item.updateCheck = "unavailable";
              if (result?.issue) item.updateIssue = result.issue;
            }
          }),
        );
        return { known, warnings };
      }),
    );
    input.signal.throwIfAborted();
    for (const [item, checks] of alternatives) applyCatalogUpdate(item, checks);
    for (const report of reports) {
      if (
        report &&
        (!report.known.some((attempt) => origins.has(attempt)) ||
          report.known.some(
            (attempt) =>
              (origins.get(attempt) ?? attempt).updateCheck === "unavailable",
          ))
      )
        warnings.push(...report.warnings);
    }
  }
  function markDuplicates(items) {
    for (const item of items) delete item.duplicates;
    const groups = new Map();
    for (const item of items) {
      if (!item.platform || !item.projectId) continue;
      for (const identity of [item, ...(item.catalogAliases ?? [])]) {
        const key = `${identity.platform}:${identity.projectId}`;
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
    }
    for (const group of groups.values())
      if (group.length > 1)
        for (const item of group)
          item.duplicates = [
            ...new Set([
              ...(item.duplicates ?? []),
              ...group
                .filter((other) => other !== item)
                .map((other) => other.path),
            ]),
          ];
  }
  async function installed(
    input,
    mode = enabled(input?.identityOnly) ? "identities" : "full",
  ) {
    input = selection(input);
    const cacheGeneration = metadataCache?.generation;
    const scope = JSON.stringify([
      input.target,
      input.type,
      input.gameVersion,
      input.loader,
    ]);
    const existingCheck = backgroundChecks.get(scope);
    if (
      !enabled(input.local) &&
      mode === "full" &&
      existingCheck &&
      !existingCheck.done
    ) {
      return structuredClone({
        items: existingCheck.items,
        warnings: [...new Set(existingCheck.warnings)],
        checkingUpdates: !existingCheck.done,
        progress: {
          completed: existingCheck.items.filter(
            (item) => item.updateCheck !== "pending",
          ).length,
          total: existingCheck.items.length,
        },
      });
    }
    const completedCheck =
      !enabled(input.local) && mode === "full" && existingCheck?.done
        ? existingCheck
        : null;
    if (completedCheck) backgroundChecks.delete(scope);
    const scanWarnings = [];
    const items =
      input.type === "modpack"
        ? receipts
            .filter((item) => item.type === "modpack" && item.pack)
            .map((item) => ({
              ...item,
              name: item.title,
              addedAt: receiptAddedAt(item),
              modifiedAt: receiptDate(item.installedAt),
            }))
        : await scan(input.type, input.signal, scanWarnings, {
            quick: enabled(input.local) && enabled(input.quick),
            contentScope: input.target,
            prune: mode !== "identities",
          });
    for (const item of items) {
      const url = projectPageUrl(item);
      if (url) item.url = url;
      if (mode !== "full") continue;
      restoreCatalogUpdates(input, item, item.catalogAliases ?? []);
    }
    markDuplicates(items);
    if (enabled(input.local)) return { items, warnings: scanWarnings };
    if (completedCheck && !enabled(input.refresh)) {
      const previous = new Map(
        completedCheck.items.map((item) => [item.path, item]),
      );
      // The provider result only describes the files that existed when it began.
      // Reuse it only after a fresh scan verifies the same paths and checksums.
      // Unreadable files stay unverified placeholders; they cannot benefit from
      // another provider check and must not restart a completed background job.
      if (
        items.every(
          (item) =>
            (input.type !== "modpack" && !item.sha512) ||
            (item.sha512 && previous.get(item.path)?.sha512 === item.sha512),
        )
      ) {
        for (const item of items) {
          if (!item.sha512) {
            item.updateCheck = "unavailable";
            continue;
          }
          const checked = previous.get(item.path);
          Object.assign(item, identityFields(checked), {
            updateCheck: checked.updateCheck,
          });
          if (checked.update) item.update = checked.update;
          else delete item.update;
          if (checked.updateIssue) item.updateIssue = checked.updateIssue;
          else delete item.updateIssue;
          if (checked.updateSource) item.updateSource = checked.updateSource;
          if (checked.catalogAliases)
            item.catalogAliases = checked.catalogAliases;
        }
        markDuplicates(items);
        return structuredClone({
          items,
          warnings: [...new Set([...scanWarnings, ...completedCheck.warnings])],
          checkingUpdates: false,
          progress: { completed: items.length, total: items.length },
        });
      }
    }
    const flightKey = JSON.stringify([
      cacheGeneration,
      input.target,
      input.type,
      input.gameVersion,
      input.loader,
      enabled(input.refresh),
      mode,
      items.map((item) => [
        item.path,
        item.sha512,
        item.platform,
        item.projectId,
        item.versionId,
      ]),
    ]);
    let task = inventoryFlights.get(flightKey);
    if (!task) {
      task = (async () => {
        const warnings = [...scanWarnings];
        const signal = AbortSignal.any([
          lifetime.signal,
          // GET recovery may span a provider rate-limit window. Local results
          // are already visible, and polling joins this bounded background job.
          AbortSignal.timeout(90000),
        ]);
        try {
          await installedDetails(
            { ...input, signal },
            items,
            warnings,
            mode,
            cacheGeneration,
          );
        } catch (cause) {
          warnings.push(
            signal.aborted
              ? "Some mod details or update checks took too long. Your installed files are still shown. Refresh to retry."
              : cause.message,
          );
        }
        const identityWarnings = [
          ...new Set(
            warnings.filter((message) => /identification:/i.test(message)),
          ),
        ];
        for (const item of items) {
          if (
            mode === "full" &&
            !["checked", "unlisted"].includes(item.updateCheck)
          )
            item.updateCheck = "unavailable";
          if (!item.sha512 || cacheGeneration !== metadataCache?.generation)
            continue;
          const previous = identities.get(item.sha512);
          // A lookup must not replace richer metadata from a concurrent full
          // inventory, or cache an unknown result before JAR recovery ran.
          if (
            (mode !== "full" && previous?.value?.platform) ||
            (mode === "exact" && !item.platform)
          )
            continue;
          if (
            item.platform &&
            (mode === "full" || !metadataCache?.identity(item.sha512))
          )
            metadataCache?.rememberIdentity(
              item.sha512,
              identityFields(item),
              cacheGeneration,
            );
          // Polling an unchanged negative result must not renew its retry
          // deadline forever while a provider recovers in the background.
          if (
            !item.platform &&
            previous?.expiresAt > Date.now() &&
            !enabled(input.refresh)
          )
            continue;
          if (item.platform || (!previous?.value?.platform && !signal.aborted))
            remember(identities, item.sha512, {
              value: identityFields(item),
              expiresAt:
                Date.now() +
                (item.platform
                  ? 10 * 60_000
                  : identityWarnings.length
                    ? 30_000
                    : 60_000),
              warnings: !item.platform ? identityWarnings : undefined,
            });
        }
        markDuplicates(items);
        return { items, warnings: [...new Set(warnings)] };
      })();
      inventoryFlights.set(flightKey, task);
      void task.then(
        () => inventoryFlights.delete(flightKey),
        () => inventoryFlights.delete(flightKey),
      );
    }
    if (mode === "full" && enabled(input.background)) {
      const entry = { items, warnings: scanWarnings, done: false, task };
      backgroundChecks.set(scope, entry);
      void task.then(
        (result) => {
          entry.items = result.items;
          entry.warnings = result.warnings;
          entry.done = true;
        },
        (cause) => {
          for (const item of entry.items)
            if (item.updateCheck === "pending")
              item.updateCheck = "unavailable";
          entry.warnings = [
            ...entry.warnings,
            cause?.message ||
              "The update check could not finish. Refresh to retry.",
          ];
          entry.done = true;
        },
      );
      return structuredClone({
        items,
        warnings: scanWarnings,
        checkingUpdates: true,
        progress: { completed: 0, total: items.length },
      });
    }
    return structuredClone(await abortable(task, input.signal));
  }

  async function curseFileIdentity(item, signal) {
    const target = await safePath(serverDir, item.path);
    const stamp = fileStamp(await fs.lstat(target, EXACT));
    const cached = fileCache.get(item.path);
    if (
      cached?.stamp === stamp &&
      cached.sha512 === item.sha512 &&
      cached.sha1 &&
      cached.fingerprint !== undefined
    )
      return cached;

    const digest = await fileHashes(
      target,
      ["sha512", "sha1", "fingerprint"],
      signal,
    );
    if (
      digest.sha512 !== item.sha512 ||
      fileStamp(await fs.lstat(target, EXACT)) !== stamp
    )
      throw error(409, "The file changed while checking its identity.");
    remember(fileCache, item.path, { stamp, ...digest });
    return digest;
  }

  async function installedDetails(
    input,
    items,
    warnings,
    mode,
    cacheGeneration = metadataCache?.generation,
  ) {
    if (input.type === "modpack") {
      if (mode !== "full") return;
      await Promise.all([
        enrichProjectMetadata(
          items,
          warnings,
          input.signal,
          "url",
          cacheGeneration,
          input.type,
        ),
        checkUpdates(
          { ...input, gameVersion: "", loader: "" },
          items,
          warnings,
        ),
      ]);
      input.signal.throwIfAborted();
      for (const item of items) item.name = item.title;
      return;
    }
    const unknown = items.filter(
      (item) =>
        item.sha512 &&
        !item.platform &&
        (enabled(input.refresh) ||
          !(identities.get(item.sha512)?.expiresAt > Date.now())),
    );
    for (const item of items) {
      const cached = identities.get(item.sha512);
      if (
        !enabled(input.refresh) &&
        cached?.expiresAt > Date.now() &&
        cached.warnings
      )
        warnings.push(...cached.warnings);
    }
    const wantsAlias = (item, platform) => {
      if (!item.sha512 || otherCatalog(item.platform) !== platform)
        return false;
      const cached = catalogLookups.get(`${platform}:${item.sha512}`);
      if (cached?.identity) {
        item.catalogAliases = [cached.identity];
        return false;
      }
      return enabled(input.refresh) || !(cached?.retryAt > Date.now());
    };
    const noteLookup = (
      item,
      platform,
      identity,
      versionName,
      retryMs = 600_000,
    ) => {
      if (cacheGeneration === metadataCache?.generation) {
        const key = `${platform}:${item.sha512}`;
        if (identity || !catalogLookups.get(key)?.identity)
          remember(
            catalogLookups,
            key,
            identity ? { identity } : { retryAt: Date.now() + retryMs },
          );
      }
      if (!identity) return;
      if (!item.platform)
        Object.assign(item, identity, { versionName, title: versionName });
      else if (item.platform !== platform) item.catalogAliases = [identity];
    };
    const modrinth = providers.find((value) => value.id === "modrinth");
    const modrinthItems = [
      ...unknown,
      ...items.filter((item) => wantsAlias(item, "modrinth")),
    ];
    if (modrinthItems.length) {
      const applyIdentities = (matches) => {
        if (input.signal.aborted) return;
        for (const item of modrinthItems) {
          const version = matches[item.sha512];
          if (version)
            noteLookup(
              item,
              "modrinth",
              {
                platform: "modrinth",
                projectId: String(version.project_id),
                versionId: String(version.id),
              },
              version.name,
            );
        }
      };
      try {
        const result = await abortable(
          (modrinth.identifyInstalled ?? modrinth.identify)(
            [...new Set(modrinthItems.map((item) => item.sha512))],
            {
              signal: input.signal,
              refresh: enabled(input.refresh),
              // Keep confirmed identities visible even when another file's
              // fallback lookup outlasts this inventory's deadline.
              onProgress: ({ matches }) => applyIdentities(matches),
            },
          ),
          input.signal,
        );
        const matches = modrinth.identifyInstalled ? result.matches : result;
        if (modrinth.identifyInstalled)
          warnings.push(
            ...(result.warnings ?? []).map(
              (warning) => `Modrinth identification: ${warning}`,
            ),
          );
        applyIdentities(matches);
        for (const item of modrinthItems) {
          if (!matches[item.sha512])
            noteLookup(
              item,
              "modrinth",
              null,
              undefined,
              result.warnings?.length ? 30_000 : 600_000,
            );
        }
      } catch (cause) {
        input.signal.throwIfAborted();
        for (const item of modrinthItems)
          noteLookup(item, "modrinth", null, undefined, 30_000);
        warnings.push(`Modrinth identification: ${cause.message}`);
      }
    }
    input.signal.throwIfAborted();
    if (await key()) {
      const candidates = items.filter(
        (item) =>
          item.size <= maxPackageFileSize &&
          ((unknown.includes(item) && !item.platform) ||
            wantsAlias(item, "curseforge")),
      );
      const fingerprints = new Map();
      for (const item of candidates) {
        input.signal.throwIfAborted();
        try {
          const digest = await curseFileIdentity(item, input.signal);
          fingerprints.set(item, digest);
        } catch (cause) {
          input.signal.throwIfAborted();
          noteLookup(item, "curseforge", null, undefined, 30_000);
          warnings.push(
            `CurseForge identification: ${item.name}: ${cause.message}`,
          );
        }
      }
      if (fingerprints.size) {
        try {
          const lookup = new Set(
            [...fingerprints.values()].map((digest) => digest.fingerprint),
          );
          const result = await abortable(
            providers
              .find((value) => value.id === "curseforge")
              .identifyFingerprints([...lookup], { signal: input.signal }),
            input.signal,
          );
          for (const [item, digest] of fingerprints) {
            const matches = result.exactMatches?.filter(
              (value) =>
                value.file?.fileFingerprint === digest.fingerprint &&
                value.file.hashes?.some(
                  (hash) =>
                    hash.algo === 1 &&
                    hash.value?.toLowerCase() === digest.sha1,
                ),
            );
            const file = matches?.length === 1 ? matches[0].file : null;
            const projectId = file && (file.modId ?? matches[0].id);
            noteLookup(
              item,
              "curseforge",
              projectId && file.id
                ? {
                    platform: "curseforge",
                    projectId: String(projectId),
                    versionId: String(file.id),
                  }
                : null,
              file?.displayName,
            );
          }
        } catch (cause) {
          input.signal.throwIfAborted();
          for (const item of fingerprints.keys())
            noteLookup(item, "curseforge", null, undefined, 30_000);
          warnings.push(`CurseForge identification: ${cause.message}`);
        }
      }
    }
    input.signal.throwIfAborted();
    // Mutation previews use exact identifiers, whereas catalog browsing can
    // also recognize a repackaged JAR by its verified archive contents.
    if (mode === "exact") return;
    const known = new Set(items.filter((item) => item.platform));
    const details = async (entries) => {
      if (mode !== "full") return;
      await Promise.all([
        enrichProjectMetadata(
          entries,
          warnings,
          input.signal,
          "url",
          cacheGeneration,
          input.type,
        ),
        checkUpdates(input, entries, warnings),
      ]);
    };
    const recoverMissing = async () => {
      if (input.type === "mod" && modrinth.installedCandidates) {
        let downloadBytes = 0;
        await parallel(
          unknown.filter(
            (item) =>
              !item.platform && item.size >= 22 && item.size <= 128 * 1024 ** 2,
          ),
          2,
          async (item) => {
            try {
              const target = await safePath(serverDir, item.path);
              const before = await fs.lstat(target, EXACT);
              if (
                !before.isFile() ||
                before.isSymbolicLink() ||
                before.size > 128 * 1024 ** 2
              )
                return;
              const handle = await fs.open(target, "r");
              let source;
              try {
                if (fileStamp(await handle.stat(EXACT)) !== fileStamp(before))
                  return;
                const chunks = [];
                let size = 0;
                input.signal.throwIfAborted();
                for await (const chunk of handle.createReadStream({
                  autoClose: false,
                  signal: input.signal,
                })) {
                  if ((size += chunk.length) > 128 * 1024 ** 2) return;
                  chunks.push(chunk);
                }
                source = Buffer.concat(chunks);
                if (
                  fileStamp(await handle.stat(EXACT)) !== fileStamp(before) ||
                  createHash("sha512").update(source).digest("hex") !==
                    item.sha512
                )
                  return;
              } finally {
                await handle.close();
              }
              const identity = await recoverJarIdentity(source, {
                ...input,
                name: item.name,
                provider: modrinth,
                request,
                temporaryDirectory: async () =>
                  fs.mkdtemp(await privatePath("identity-")),
                reserve: (bytes) => {
                  if (downloadBytes + bytes > 256 * 1024 ** 2) return false;
                  downloadBytes += bytes;
                  return true;
                },
              });
              input.signal.throwIfAborted();
              if (
                identity &&
                fileStamp(await fs.lstat(target, EXACT)) === fileStamp(before)
              )
                Object.assign(item, identity);
            } catch (cause) {
              input.signal.throwIfAborted();
              warnings.push(
                `Modrinth identification: ${item.name}: ${cause.message}`,
              );
            }
          },
          input.signal,
        );
      }
      await details(items.filter((item) => item.platform && !known.has(item)));
    };
    // Slow discovery of unknown files must not block already-known projects.
    await Promise.all([details([...known]), recoverMissing()]);
    input.signal.throwIfAborted();
  }
  async function config(input = {}) {
    const current = await getServer();
    const warnings = [];
    if (
      !versionsCache ||
      Date.now() - versionsCachedAt > 3_600_000 ||
      enabled(input.refresh)
    ) {
      try {
        versionsCache = await providers[0].gameVersions();
        versionsCachedAt = Date.now();
      } catch (cause) {
        warnings.push(`Minecraft version catalog: ${cause.message}`);
      }
    }
    const secret = await key();
    return {
      platforms: providers.map((value) => ({
        id: value.id,
        name: value.name,
        types: value.types,
        sortOptions: (value.sortOptions ?? []).map(({ id, label }) => ({
          id,
          label,
        })),
        available:
          value.available !== false && (!value.requiresKey || !!secret),
        requiresKey: !!value.requiresKey,
        keyConfigured: value.requiresKey ? !!secret : undefined,
        reason:
          value.requiresKey && !secret
            ? "Add a CurseForge API key in Launchpad settings."
            : value.reason,
      })),
      types,
      // Older remote panels ignore unknown request fields. The shared UI must
      // see explicit target support before sending any AutoModpack requests.
      targets: ["server", "automodpack"],
      liveContentChanges: !ctx.catalogOnly,
      // Older panels ignore `paths` and would reject a bulk removal review.
      bulkRemoval: true,
      loaders,
      gameVersions: versionsCache ?? [],
      gameVersion: current.gameVersion ?? null,
      loader: current.loader ?? null,
      status: current.status,
      warnings,
      job:
        lastJob && terminal?.visible(jobs.get(lastJob))
          ? publicJob(jobs.get(lastJob))
          : null,
    };
  }
  async function resolveTree(
    input,
    stage,
    local,
    shared,
    clients,
    rootRelease,
  ) {
    const installedRoots = projectFiles(local, input);
    const rootIsActive = !installedRoots.some((item) => item.active === false);
    const files = [],
      warnings = [],
      clientDependencies = [],
      clientRequirements = new WeakMap(),
      unavailableDependencies = [],
      recoveredDependencies = new Set(),
      attempted = new Set(),
      visited = new Map(),
      preservedDependencies = new Set(),
      reusedDependencies = new Map();
    let inspectedFiles = 0,
      inspectionBytes = 0;
    let rootResult;
    async function readVerifiedInstalled(existing, artifact, fail) {
      const sizeLimit = artifact ? artifact.size : existing.size;
      if (
        !Number.isSafeInteger(sizeLimit) ||
        sizeLimit < 0 ||
        sizeLimit > 64 * 1024 ** 2
      )
        throw fail();
      const handle = await fs.open(
        await safePath(serverDir, existing.path),
        "r",
      );
      let source;
      try {
        const before = await handle.stat(EXACT);
        if (!before.isFile() || Number(before.size) !== sizeLimit) throw fail();
        const chunks = [];
        let size = 0;
        for await (const chunk of handle.createReadStream({
          autoClose: false,
        })) {
          input.signal?.throwIfAborted();
          if ((size += chunk.length) > sizeLimit) throw fail();
          chunks.push(chunk);
        }
        source = Buffer.concat(chunks);
        const [algorithm, expectedHash] = artifact
          ? strongestHash(artifact.hashes)
          : ["sha512", existing.sha512];
        const sha512 = createHash("sha512").update(source).digest("hex");
        if (
          fileStamp(before) !== fileStamp(await handle.stat(EXACT)) ||
          source.length !== sizeLimit ||
          sha512 !== existing.sha512 ||
          (algorithm === "sha512"
            ? sha512
            : createHash(algorithm).update(source).digest("hex")) !==
            expectedHash
        )
          throw error(
            409,
            `${existing.path} changed after identification. Refresh installed mods and review the update again.`,
          );
      } finally {
        await handle.close();
      }
      return source;
    }
    async function archiveForCompatibility(file, hosts) {
      if (
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > 64 * 1024 ** 2
      )
        return null;
      if (!file.stagedPath) {
        if (
          inspectedFiles >= 16 ||
          inspectionBytes + file.size > 128 * 1024 ** 2
        )
          return null;
        inspectionBytes += file.size;
        const target = path.join(
          stage,
          `compatibility-${++inspectedFiles}.jar`,
        );
        await downloadVerified(file, target, hosts, request, {
          signal: input.signal,
          curseforgeKey: key,
        });
        file.stagedPath = target;
      }
      await verifyStaged(file, stage, input.signal);
      return file.stagedPath;
    }
    async function sideArchive(file, project, hosts, inventory = local) {
      // The same release may already be installed under a different name.
      // Never download it again just to read its loader metadata.
      if (!file.stagedPath && file.size <= 64 * 1024 ** 2) {
        const [algorithm, expected] = strongestHash(file.hashes);
        const existing = inventory.find(
          (item) =>
            item.sha512 &&
            item.size === file.size &&
            (algorithm === "sha512"
              ? item.sha512 === expected
              : item.path === file.path ||
                item.path === `mods/${file.path}` ||
                inCatalog(item, project.platform).projectId ===
                  project.projectId),
        );
        if (
          existing &&
          (algorithm === "sha512" ||
            (await fileHash(
              await safePath(serverDir, existing.path),
              algorithm,
              input.signal,
            )) === expected)
        )
          return readVerifiedInstalled(existing, file, () =>
            error(409, `${existing.path} changed during review.`),
          );
      }
      try {
        return await archiveForCompatibility(file, hosts);
      } catch (cause) {
        // A failed JAR download isn't a missing catalog entry.
        if (cause.status === 404)
          throw error(
            502,
            `Could not download ${file.path} to check its dependencies.`,
          );
        throw cause;
      }
    }
    async function parentClientRequirements(parent) {
      if (!clientRequirements.has(parent)) {
        const source = await sideArchive(parent, parent, parent.hosts);
        clientRequirements.set(
          parent,
          source ? await clientOnlyForgeRequirements(source, input) : new Set(),
        );
      }
      return clientRequirements.get(parent);
    }
    async function clientRequirement(value, result, found, parentFiles) {
      // CurseForge's "required" relationship has no side. Prove the edge
      // using the selected parent's declaration and the child's root mod ID.
      if (
        input.target !== "server" ||
        input.type !== "mod" ||
        !["forge", "neoforge"].includes(input.loader) ||
        result.serverRequired ||
        result.archive ||
        result.files?.length !== 1 ||
        parentFiles?.length !== 1
      )
        return;
      const requirements = await parentClientRequirements(parentFiles[0]);
      if (!requirements.size) return;
      const [file] = result.files;
      const inventory = (await clients()).identified.items;
      const source = await sideArchive(file, value, found.downloadHosts, [
        ...local,
        ...inventory,
      ]);
      if (!source) return;
      const { ids } = await inspectForgeDependency(source, input);
      if (ids.length !== 1 || !requirements.has(ids[0])) return;
      return { id: ids[0], file };
    }
    async function checkParentRange(parentFiles, source, fail) {
      if (parentFiles?.length !== 1) throw fail();
      const [parent] = parentFiles;
      const archive = parent.regularItem
        ? await readVerifiedInstalled(parent.regularItem, parent, fail)
        : await archiveForCompatibility(parent, parent.hosts);
      if (
        !archive ||
        !(await installedDependencySatisfies(archive, source, {
          loader: input.loader,
          signal: input.signal,
          includeClient: input.target === "automodpack",
        }))
      )
        throw fail();
    }
    async function preserveInstalled(
      found,
      value,
      parentFiles,
      inventory = local,
    ) {
      const matches = projectFiles(inventory, value);
      if (matches.length > 1)
        throw error(
          409,
          `Multiple installed files match this project: ${matches.map((item) => item.path).join(", ")}. Remove the duplicate before updating.`,
        );
      const existing = matches[0];
      const dependencyKey = `${value.platform}:${value.projectId}`;
      if (
        !existing ||
        (existing.versionId === value.versionId &&
          !preservedDependencies.has(dependencyKey))
      )
        return null;
      const fail = () =>
        error(
          409,
          `${existing.title || "The dependency"} is already installed, but its version could not be verified against this mod's requirements. Review the required dependency versions before installing.`,
        );
      if (
        !parentFiles ||
        parentFiles.length !== 1 ||
        !["forge", "neoforge"].includes(input.loader)
      )
        throw fail();
      const result = await found.resolve({
        ...value,
        stage,
        versionId: existing.versionId,
      });
      if (result.archive || result.files?.length !== 1) throw fail();
      const artifact = result.files[0];
      const source = await readVerifiedInstalled(existing, artifact, fail);
      await checkParentRange(parentFiles, source, fail);
      preservedDependencies.add(dependencyKey);
      value.versionId = existing.versionId;
      // Keep the exact installed path, including locally renamed JARs. It must
      // pass the ordinary unchanged-byte and pre-promotion snapshot checks.
      return {
        ...result,
        files: [{ ...artifact, path: existing.path, preserveInstalled: true }],
      };
    }
    async function reuseRegularDependency(found, value, result, parentFiles) {
      const project = `${value.platform}:${value.projectId}`;
      if (
        !shared ||
        shared.rootKeys.has(project) ||
        projectFiles(local, value).length
      )
        return null;
      await shared.load();
      const artifact =
        !result.archive && result.files?.length === 1 ? result.files[0] : null;
      const checksum = artifact && strongestHash(artifact.hashes);
      const matches = (
        await mapReview(
          shared.items.map((item) => inCatalog(item, value.platform)),
          async (item) => {
            if (item.platform === value.platform) {
              if (item.projectId !== value.projectId) return null;
            } else {
              if (!item.sha512 || !artifact || item.size !== artifact.size)
                return null;
              const [algorithm, expected] = checksum;
              const actual =
                algorithm === "sha512"
                  ? item.sha512
                  : await fileHash(
                      await safePath(serverDir, item.path),
                      algorithm,
                      input.signal,
                    );
              if (actual !== expected) return null;
            }
            return (await shared.includes(item, input.loader)) ? item : null;
          },
          input.signal,
        )
      ).filter(Boolean);
      let catalogMetadata;
      if (
        !matches.length &&
        artifact &&
        ["forge", "neoforge"].includes(input.loader)
      ) {
        const alternatives = await shared.alternatives(value.platform);
        if (alternatives.length) {
          const archive = await archiveForCompatibility(
            artifact,
            found.downloadHosts,
          );
          if (archive) {
            catalogMetadata = await inspectForgeDependency(archive, input);
            for (const { item, metadata } of alternatives)
              if (metadata.ids.some((id) => catalogMetadata.ids.includes(id)))
                matches.push(item);
          }
        }
      }
      if (!matches.length) return null;
      if (matches.length > 1)
        throw error(
          409,
          `Multiple active files in regular Mods match ${result.title || value.projectId}. Remove the duplicate before reviewing this installation.`,
        );
      const existing = matches[0];
      const fail = () =>
        error(
          409,
          `${existing.title || existing.path} is already supplied by regular Mods, but its version could not be verified against this dependency. Update it in the Mods tab or adjust AutoModpack's pack rules before reviewing this installation.`,
        );
      if (!artifact) throw fail();
      if (catalogMetadata) {
        // A release missing from the catalog has no known dependency graph.
        // Reuse a standalone library only when both JARs declare equivalent
        // runtime requirements and the parent accepts the actual local version.
        const source = await readVerifiedInstalled(existing, null, fail);
        const verified = await inspectForgeDependency(source, input);
        if (
          !catalogMetadata.standaloneRules ||
          result.dependencies?.length ||
          !isDeepStrictEqual(
            verified.standaloneRules,
            catalogMetadata.standaloneRules,
          )
        )
          throw fail();
        await checkParentRange(parentFiles, source, fail);
        preservedDependencies.add(project);
      } else if (
        existing.platform === value.platform &&
        (String(existing.versionId) !== String(value.versionId) ||
          preservedDependencies.has(project))
      ) {
        try {
          result = await preserveInstalled(found, value, parentFiles, [
            existing,
          ]);
          if (!result) throw fail();
        } catch (cause) {
          input.signal?.throwIfAborted();
          throw error(409, `${fail().message} ${cause.message}`);
        }
      } else {
        const source = await readVerifiedInstalled(existing, artifact, fail);
        if (preservedDependencies.has(project))
          await checkParentRange(parentFiles, source, fail);
      }
      reusedDependencies.set(existing.path, existing);
      return { ...result, regularItem: existing };
    }
    async function visit(
      value,
      depth = 0,
      requiredBy,
      parentFiles,
      parentKey = "",
    ) {
      // Different dependents must each prove their own range, even if they
      // repeat the same incorrect catalog pin. Deduplicate only the same edge.
      const attemptKey = `${parentKey}>${value.platform}:${value.projectId ?? ""}:${value.versionId ?? ""}`;
      if (attempted.has(attemptKey)) return;
      if (depth > 20 || attempted.size >= 100)
        throw error(
          400,
          "This dependency graph is too large to install automatically.",
        );
      // Missing projects count toward the budget too, before any network work.
      attempted.add(attemptKey);
      const found = await provider(value.platform);
      if (!found.types.includes(value.type))
        throw error(
          400,
          "This provider does not support the selected content type.",
        );
      let result;
      let reused = false;
      let recoveringDependency = false;
      const pinnedVersion = value.versionId;
      const skipClientDependency = (title, requirement) => {
        const warning = requirement
          ? `${requiredBy} requires ${title || value.projectId} only on clients. Manage it in AutoModpack → Mods.`
          : `Skipped ${title || value.projectId}, required by ${requiredBy}: ${found.name} marks it as client-only content.`;
        if (!rootIsActive || !installedRoots.length) {
          warnings.push(warning);
          return;
        }
        clientDependencies.push({
          platform: value.platform,
          projectId: value.projectId,
          pinnedVersion,
          warning,
          requirement,
          parentPath: parentFiles?.length === 1 ? parentFiles[0].path : null,
        });
      };
      try {
        if (!value.projectId && value.versionId && found.version)
          value.projectId = String(
            (await found.version(value.versionId)).project_id,
          );
        if (!value.versionId) {
          const dependency =
            depth && value.type === "mod"
              ? await found.dependencyInfo?.(value)
              : null;
          if (
            dependency?.clientOnly === true &&
            input.target !== "automodpack"
          ) {
            skipClientDependency(dependency.title);
            return;
          }
          const versions = (await found.versions(value)).filter(
            (version) => version.downloadable !== false,
          );
          value.versionId = versions.sort((a, b) =>
            (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""),
          )[0]?.id;
          if (!value.versionId)
            throw error(
              400,
              `${dependency?.title || value.projectId || "The selected project"}${requiredBy ? `, required by ${requiredBy},` : ""} has no compatible downloadable version for ${input.loader} on Minecraft ${input.gameVersion}. Choose another project version or install a compatible dependency manually before continuing.`,
            );
        }
        const key = `${value.platform}:${value.projectId}`;
        if (
          visited.get(key) === String(value.versionId) &&
          !preservedDependencies.has(key)
        )
          return;
        try {
          result =
            !depth && rootRelease
              ? rootRelease
              : await found.resolve({ ...value, stage });
        } catch (cause) {
          // Only the selected dependency's metadata can exclude it. A failure
          // while verifying a different installed release must still block.
          if (
            depth &&
            value.type === "mod" &&
            input.target !== "automodpack" &&
            cause.code === "CLIENT_ONLY_CONTENT"
          ) {
            skipClientDependency(cause.title);
            return;
          }
          if (
            !depth ||
            cause.code !== "INCOMPATIBLE_VERSION" ||
            !found.compatibleDependencyVersion
          )
            throw cause;
          recoveringDependency = true;
          const compatible = await found.compatibleDependencyVersion(value);
          if (!compatible)
            throw error(
              400,
              `${cause.message} A matching release for this required dependency could not be verified. Choose another project version or correct the dependency before installing.`,
            );
          value.versionId = String(compatible.id);
          // Resolve the actual target-loader artifact and its dependencies.
          // The publisher's incorrect pin must never enter the install plan.
          result = await found.resolve({
            stage,
            ...value,
            expectedVersionNumber: compatible.version,
          });
        }
        if (depth) {
          const requirement = await clientRequirement(
            value,
            result,
            found,
            parentFiles,
          );
          if (requirement) {
            skipClientDependency(result.title, requirement);
            return;
          }
          const inactive =
            rootIsActive &&
            projectFiles(local, value).find((item) => item.active === false);
          if (inactive)
            throw error(
              409,
              `${inactive.title || inactive.path} is disabled but is required by ${requiredBy || "this mod"}. Enable it before reviewing this installation.`,
            );
        }
        if (
          recoveringDependency &&
          key !== `${input.platform}:${input.projectId}`
        )
          recoveredDependencies.add(key);
        if (
          depth &&
          key !== `${input.platform}:${input.projectId}` &&
          (recoveringDependency || preservedDependencies.has(key))
        )
          result =
            (await preserveInstalled(found, value, parentFiles)) ?? result;
        if (depth) {
          const retained = await reuseRegularDependency(
            found,
            value,
            result,
            parentFiles,
          );
          if (retained) {
            result = retained;
            reused = true;
          }
        }
        if (visited.has(key)) {
          if (visited.get(key) !== String(value.versionId))
            throw error(
              409,
              "Required dependencies request conflicting versions of the same project. Resolve them manually before installing.",
            );
          return;
        }
        visited.set(key, String(value.versionId));
      } catch (cause) {
        if (cause.status !== 404) throw cause;
        const key = `${value.platform}:${value.projectId}`;
        if (visited.has(key) && visited.get(key) !== String(value.versionId))
          throw error(
            409,
            "Required dependencies request conflicting versions of the same project. Resolve them manually before installing.",
          );
        if (recoveringDependency || preservedDependencies.has(key))
          throw error(
            400,
            "A compatible release for a required dependency could not be verified. Choose another project version or correct the dependency before installing.",
          );
        if (!depth)
          throw error(
            404,
            `${found.name} could not find the selected project or version. Refresh its versions and choose another release.`,
          );
        // Missing catalog entries can be checked for bundled dependencies.
        // Known incompatible dependencies must be resolved or block the plan.
        unavailableDependencies.push({
          platform: value.platform,
          projectId: value.projectId,
          versionId: value.versionId,
          requiredBy,
        });
        return;
      }
      if (!rootResult) rootResult = result;
      warnings.push(...(result.warnings ?? []));
      if (result.archive) {
        if (input.target === "automodpack")
          throw error(
            400,
            "AutoModpack stages individual content files, not modpack archives.",
          );
        if (depth)
          throw error(
            400,
            "A required dependency unexpectedly contains a modpack.",
          );
      }
      const prefix = await destination(value.type, input.target);
      const nodeFiles = [];
      for (const file of result.files ?? []) {
        // Reused server files never enter the write plan. A virtual staged
        // artifact lets their own dependencies use the usual verified resolver.
        const relative = reused ? path.posix.basename(file.path) : file.path;
        const target = safeInstallPath(
          relative.includes("/") || !prefix
            ? relative
            : `${prefix}/${relative}`,
        );
        if (
          input.target === "automodpack" &&
          !isContentPath(target, prefix, input)
        )
          throw error(
            400,
            "AutoModpack content must stay in its selected content folder.",
          );
        const planned = {
          ...file,
          path: target,
          platform: value.platform,
          projectId: value.projectId,
          versionId: String(value.versionId),
          versionName: result.versionName,
          title: result.title,
          iconUrl: result.iconUrl,
          author: result.author,
          authorLinks: result.authorLinks,
          projectUrl: projectUrl(result.url),
          type: value.type,
          hosts: found.downloadHosts,
        };
        if (!reused) files.push(planned);
        nodeFiles.push(
          reused ? { ...planned, regularItem: result.regularItem } : planned,
        );
      }
      for (const dependency of result.dependencies ?? [])
        await visit(
          {
            gameVersion: input.gameVersion,
            loader: input.loader,
            signal: input.signal,
            platform: value.platform,
            type: value.type,
            ...dependency,
            ...(input.target === "automodpack"
              ? { target: input.target, type: input.type }
              : {}),
          },
          depth + 1,
          result.title,
          nodeFiles,
          `${value.platform}:${value.projectId}:${value.versionId}`,
        );
    }
    await visit({ ...input });
    // Resolve optional project credits in batches for the whole plan, including
    // dependencies, so new receipts retain authors without per-file lookups.
    const rootMetadata = {
      ...rootResult,
      platform: input.platform,
      projectId: input.projectId,
    };
    await enrichProjectMetadata(
      [rootMetadata, ...files],
      warnings,
      input.signal,
      "projectUrl",
      metadataCache?.generation,
      input.type,
    );
    return {
      ...rootResult,
      author: rootMetadata.author,
      authorLinks: rootMetadata.authorLinks,
      url: rootMetadata.projectUrl ?? projectUrl(rootResult.url),
      files,
      warnings,
      clientDependencies,
      unavailableDependencies,
      recoveredDependencies,
      reusedDependencies: [...reusedDependencies.values()],
    };
  }
  async function inspectUnavailableDependencies(result, input, stage) {
    result.bundledDependencies = [];
    if (input.type !== "mod" || !result.unavailableDependencies.length) return;
    const parents = new Set(
      result.unavailableDependencies.map((item) => item.requiredBy),
    );
    const bundles = [];
    let inspected = 0,
      total = 0;
    for (const [index, file] of result.files.entries()) {
      if (!parents.has(file.title) || !/\.jar$/i.test(file.path)) continue;
      if (
        ++inspected > 16 ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > 64 * 1024 ** 2 ||
        (total += file.size) > 128 * 1024 ** 2
      ) {
        result.warnings.push(
          `Bundled libraries in ${file.path} could not be checked within the inspection limits.`,
        );
        continue;
      }
      let source;
      if (file.installedPath) {
        // Read a bounded snapshot so inspection never follows bytes changed
        // after the checksum comparison, or needs to download an unchanged JAR.
        const handle = await fs.open(
          await safePath(serverDir, file.installedPath),
          "r",
        );
        const chunks = [];
        let size = 0;
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size !== file.size)
            throw error(409, `${file.installedPath} changed since review.`);
          for await (const chunk of handle.createReadStream({
            autoClose: false,
          })) {
            input.signal?.throwIfAborted();
            if ((size += chunk.length) > file.size)
              throw error(409, `${file.installedPath} changed since review.`);
            chunks.push(chunk);
          }
        } finally {
          await handle.close();
        }
        source = Buffer.concat(chunks);
        const [algorithm, requiredHash] = strongestHash(file.hashes);
        if (
          source.length !== file.size ||
          createHash("sha512").update(source).digest("hex") !==
            file.installedHash ||
          createHash(algorithm).update(source).digest("hex") !== requiredHash
        )
          throw error(
            409,
            `${file.installedPath} changed since review. Review the installation again.`,
          );
      } else if (file.stagedPath) {
        await verifyStaged(file, stage, input.signal);
        source = file.stagedPath;
      } else {
        source = path.join(stage, `dependency-inspection-${index}.jar`);
        await downloadVerified(file, source, file.hosts, request, {
          signal: input.signal,
          curseforgeKey: key,
        });
        // Keep the verified download for installation instead of fetching it twice.
        file.stagedPath = source;
      }
      try {
        for (const bundled of await inspectBundledDependencies(source, {
          signal: input.signal,
          loader: input.loader,
          fingerprint: curseFingerprint,
        }))
          bundles.push({ ...bundled, bundledWith: file.path });
      } catch (cause) {
        input.signal?.throwIfAborted();
        result.warnings.push(
          `Bundled libraries in ${file.path} could not be verified: ${cause.message}`,
        );
      }
    }
    result.bundledDependencies = bundles.map(
      ({ title, version, path, bundledWith, serverCompatible }) => ({
        title,
        version,
        path,
        bundledWith,
        ...(serverCompatible === false ? { serverCompatible: false } : {}),
      }),
    );
    if (!bundles.length) return;
    const identities = [];
    for (const platform of new Set(
      result.unavailableDependencies.map((item) => item.platform),
    )) {
      const found = await provider(platform);
      const signal = AbortSignal.any(
        [input.signal, AbortSignal.timeout(8000)].filter(Boolean),
      );
      try {
        for (let offset = 0; offset < bundles.length; offset += 100) {
          const batch = bundles
            .slice(offset, offset + 100)
            .filter(
              (item) =>
                input.target === "automodpack" ||
                item.serverCompatible === true,
            );
          if (!batch.length) continue;
          if (found.identify) {
            const matches = await abortable(
              found.identify([...new Set(batch.map((item) => item.sha512))], {
                signal,
              }),
              signal,
            );
            for (const item of batch) {
              const match = matches?.[item.sha512];
              if (
                match?.project_id &&
                match.id &&
                found.compatibleBundledVersion?.(match, input) === true &&
                match.files?.some(
                  (file) => file.hashes?.sha512?.toLowerCase() === item.sha512,
                )
              )
                identities.push({
                  platform,
                  projectId: String(match.project_id),
                  versionId: String(match.id),
                });
            }
          } else if (found.identifyFingerprints) {
            const matches = await abortable(
              found.identifyFingerprints(
                [...new Set(batch.map((item) => item.fingerprint))],
                { signal },
              ),
              signal,
            );
            for (const item of batch) {
              for (const match of matches?.exactMatches ?? []) {
                if (
                  match.file?.fileFingerprint === item.fingerprint &&
                  match.file.hashes?.some(
                    (hash) =>
                      hash.algo === 1 &&
                      hash.value?.toLowerCase() === item.sha1,
                  ) &&
                  match.file.modId &&
                  match.file.id &&
                  found.compatibleBundledVersion?.(match.file, input) === true
                )
                  identities.push({
                    platform,
                    projectId: String(match.file.modId),
                    versionId: String(match.file.id),
                  });
              }
            }
          }
        }
      } catch {
        input.signal?.throwIfAborted();
        // A failed or absent identity leaves the catalog requirement unresolved.
      }
    }
    result.unavailableDependencies = result.unavailableDependencies.filter(
      (dependency) =>
        !identities.some(
          (identity) =>
            identity.platform === dependency.platform &&
            (!dependency.projectId ||
              identity.projectId === dependency.projectId) &&
            (!dependency.versionId ||
              identity.versionId === dependency.versionId) &&
            (dependency.projectId || dependency.versionId),
        ),
    );
  }
  async function verifyStaged(file, stage, signal, archive = false) {
    if (
      typeof file.stagedPath !== "string" ||
      !path.isAbsolute(file.stagedPath)
    )
      throw error(409, "A staged download is outside its installation review.");
    const relative = path.relative(stage, file.stagedPath);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes("..")
    )
      throw error(409, "A staged download is outside its installation review.");
    const target = await safePath(stage, relative.split(path.sep).join("/"));
    const size = (await fs.lstat(target)).size;
    const [algorithm, expected] = strongestHash(file.hashes);
    const maximum = (archive ? 2 * 1024 : 512) * 1024 ** 2;
    const hashes = await fileHashes(
      target,
      [algorithm, "sha512"],
      signal,
      maximum,
    );
    if (
      (file.size != null && size !== file.size) ||
      hashes[algorithm] !== expected
    )
      throw error(
        502,
        "A staged download failed its size or checksum check. No server files were changed.",
      );
    return {
      size,
      sha512: hashes.sha512,
    };
  }
  async function unpackPack(result, input, stage) {
    const found = await provider(input.platform);
    const archive =
      result.archive.stagedPath ?? path.join(stage, "package.zip");
    if (result.archive.stagedPath)
      await verifyStaged(result.archive, stage, input.signal, true);
    else
      await downloadVerified(
        { ...result.archive, archive: true },
        archive,
        found.downloadHosts,
        request,
        { signal: input.signal, curseforgeKey: key },
      );
    const extracted = path.join(stage, "archive");
    await fs.mkdir(extracted);
    const entries = await unpackProviderZip(archive, extracted, undefined, {
      signal: input.signal,
    });
    const protectedFile = (name) => name.toLowerCase() === "eula.txt";
    const files = [],
      warnings = [];
    let loaderInstall;
    if (result.archive.format === "mrpack") {
      const manifestFile = entries.find(
        (entry) => entry.path === "modrinth.index.json",
      );
      if (!manifestFile || manifestFile.size > 4 * 1024 ** 2)
        throw error(
          400,
          "This modpack is missing a supported Modrinth manifest.",
        );
      let manifest;
      try {
        manifest = JSON.parse(
          await fs.readFile(manifestFile.stagedPath, "utf8"),
        );
      } catch {
        throw error(400, "The modpack manifest is invalid.");
      }
      if (
        manifest.formatVersion !== 1 ||
        manifest.game !== "minecraft" ||
        !Array.isArray(manifest.files) ||
        manifest.files.length > 10000
      )
        throw error(400, "This Modrinth pack format is unsupported.");
      if (manifest.dependencies?.minecraft !== input.gameVersion)
        throw error(
          400,
          "The pack manifest requires a different Minecraft version.",
        );
      const loaderKeys = {
        "fabric-loader": "fabric",
        "quilt-loader": "quilt",
        forge: "forge",
        neoforge: "neoforge",
      };
      const declared = Object.keys(loaderKeys).filter(
        (key) => manifest.dependencies?.[key],
      );
      if (declared.length !== 1 || loaderKeys[declared[0]] !== input.loader)
        throw error(
          400,
          "The pack's required loader does not match the selected loader.",
        );
      loaderInstall = {
        loader: input.loader,
        gameVersion: input.gameVersion,
        loaderVersion: String(manifest.dependencies[declared[0]]),
      };
      // Some exporters write "unknown", which is not an mrpack side value.
      // Resolve only those entries by checksum; never infer server support from
      // their filename, download URL, or the pack's overall environment.
      const unknownFiles = manifest.files
        .filter((file) => file.env?.server === "unknown")
        .map((file) => {
          const name = safeInstallPath(file.path);
          let algorithm, hash;
          try {
            [algorithm, hash] = strongestHash({
              sha512: file.hashes?.sha512,
              sha1: file.hashes?.sha1,
            });
          } catch {
            throw error(
              400,
              `The pack does not provide a valid checksum to verify server support for ${name}.`,
            );
          }
          return { file, name, algorithm, hash };
        });
      const resolvedEnvironments = new Map();
      if (unknownFiles.length) {
        const signal = AbortSignal.any([
          input.signal,
          AbortSignal.timeout(15000),
        ]);
        const environments = new Map([
          ["client_only", "unsupported"],
          ["singleplayer_only", "unsupported"],
          ["client_only_server_optional", "optional"],
          ["client_or_server", "optional"],
          ["client_or_server_prefers_both", "optional"],
          ["client_and_server", "required"],
          ["server_only", "required"],
          ["server_only_client_optional", "required"],
          ["dedicated_server_only", "required"],
        ]);
        for (const algorithm of ["sha512", "sha1"]) {
          const candidates = unknownFiles.filter(
            (file) => file.algorithm === algorithm,
          );
          for (let offset = 0; offset < candidates.length; offset += 100) {
            const batch = candidates.slice(offset, offset + 100);
            let matches;
            try {
              matches = await abortable(
                providerJson("https://api.modrinth.com/v2/version_files", {
                  fetch: request,
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    hashes: [...new Set(batch.map((file) => file.hash))],
                    algorithm,
                  }),
                  signal,
                }),
                signal,
              );
            } catch {
              input.signal.throwIfAborted();
              throw error(
                502,
                `Could not check server support for ${batch[0].name}. Try again shortly or choose another modpack release.`,
              );
            }
            for (const file of batch) {
              const version = matches?.[file.hash];
              const environment = environments.get(version?.environment);
              if (
                !environment ||
                !Array.isArray(version.game_versions) ||
                !version.game_versions.includes(input.gameVersion) ||
                !Array.isArray(version.loaders) ||
                !version.loaders.includes(input.loader) ||
                !Array.isArray(version.files) ||
                !version.files.some(
                  (download) =>
                    typeof download.hashes?.[algorithm] === "string" &&
                    download.hashes[algorithm].toLowerCase() === file.hash,
                )
              )
                throw error(
                  400,
                  `The pack does not declare server support for ${file.name}, and its exact release could not be verified. Choose another modpack release or ask its author to correct the manifest.`,
                );
              resolvedEnvironments.set(file.file, environment);
            }
          }
        }
      }
      for (const file of manifest.files) {
        const name = safeInstallPath(file.path);
        const environment =
          file.env?.server === "unknown"
            ? resolvedEnvironments.get(file)
            : file.env?.server;
        if (
          environment !== undefined &&
          !["required", "optional", "unsupported"].includes(environment)
        )
          throw error(
            400,
            `The pack has invalid server-side dependency metadata for ${name}.`,
          );
        if (environment === "unsupported" || environment === "optional") {
          warnings.push(
            `Skipped ${name}: ${environment === "unsupported" ? "client-only" : "optional server file"}.`,
          );
          continue;
        }
        if (protectedFile(name)) {
          warnings.push(`Preserved server data: ${name}.`);
          continue;
        }
        if (!Array.isArray(file.downloads) || !file.downloads.length)
          throw error(
            400,
            `The pack has no automated download for ${name}. Obtain this file from its author manually.`,
          );
        const hosts = [
          ...new Set([
            ...found.downloadHosts,
            "cdn.modrinth.com",
            "edge.forgecdn.net",
            "mediafilez.forgecdn.net",
            "media.forgecdn.net",
          ]),
        ];
        const url = file.downloads.find((url) => {
          try {
            checkedProviderUrl(url, hosts);
            return true;
          } catch {
            return false;
          }
        });
        if (!url)
          throw error(
            400,
            `The pack requires ${name} from an unsupported host. Download restricted files manually from the author.`,
          );
        strongestHash(file.hashes);
        files.push({
          path: name,
          url,
          size: file.fileSize,
          hashes: file.hashes,
          hosts,
        });
      }
      const overrides = new Map();
      for (const prefix of ["overrides/", "server-overrides/"])
        for (const entry of entries.filter((entry) =>
          entry.path.startsWith(prefix),
        )) {
          const name = safeInstallPath(entry.path.slice(prefix.length));
          if (protectedFile(name)) {
            warnings.push(`Preserved server data: ${name}.`);
            continue;
          }
          overrides.set(name.toLowerCase(), { ...entry, path: name });
        }
      files.push(...overrides.values());
    } else if (result.archive.format === "server-zip") {
      const roots = new Set(entries.map((entry) => entry.path.split("/")[0]));
      const root = roots.size === 1 ? [...roots][0] : null;
      const wrapped =
        root &&
        entries.every((entry) => entry.path.includes("/")) &&
        !/^(?:mods|config|defaultconfigs|libraries|plugins|datapacks|kubejs|scripts|overrides|server-overrides)$/i.test(
          root,
        ) &&
        entries.some((entry) =>
          /^(?:mods|config|libraries|plugins)\//i.test(
            entry.path.slice(root.length + 1),
          ),
        );
      if (wrapped)
        warnings.push(
          `Installed files from the archive's ${root} folder into the server folder.`,
        );
      for (const entry of entries) {
        const relative = wrapped
          ? entry.path.slice(root.length + 1)
          : entry.path;
        if (protectedFile(relative)) {
          warnings.push(`Preserved server data: ${relative}.`);
          continue;
        }
        files.push({ ...entry, path: relative });
      }
      loaderInstall =
        result.loaderInstall ?? (await inferPackRuntime(files, input));
    } else throw error(400, "This provider's archive format is unsupported.");
    return { files, warnings, loaderInstall };
  }
  async function verifyModReplacements(input, stage, local, files, warnings) {
    if (
      input.type !== "mod" ||
      !files.some((file) => file.action === "replace")
    )
      return;
    const replaced = new Set(
      files.flatMap((file) =>
        [file.expected ? file.path : null, file.previous?.path].filter(Boolean),
      ),
    );
    const inspect = async (source, relativePath) => {
      try {
        const metadata = await inspectInstalledMod(source, {
          loader: input.loader,
          signal: input.signal,
          includeClient: input.target === "automodpack",
        });
        return { providesMods: metadata.provided.length > 0 };
      } catch (cause) {
        input.signal.throwIfAborted();
        return {
          warning: `Dependency requirements in ${relativePath} could not be verified: ${cause.message}`,
        };
      }
    };
    const inspected = await mapReview(
      local.filter((row) => row.active !== false && replaced.has(row.path)),
      async (row) => inspect(await safePath(serverDir, row.path), row.path),
      input.signal,
    );
    warnings.push(
      ...inspected.flatMap((value) => (value.warning ? [value.warning] : [])),
    );
    if (!inspected.some((row) => row.providesMods)) return;
    if (
      files.reduce((total, file) => total + (file.size ?? 0), 0) >
      2 * 1024 ** 3
    )
      throw error(400, "This installation exceeds the 2 GB total size limit.");
    let downloaded = 0;
    const candidates = await mapReview(
      files.filter((file) => !/\.disabled$/i.test(file.path)),
      async (file, index) => {
        if (!file.stagedPath) {
          const source = path.join(stage, `update-dependency-${index}.jar`);
          await downloadVerified(file, source, file.hosts, request, {
            signal: input.signal,
            curseforgeKey: key,
          });
          file.stagedPath = source;
        }
        const verified = await verifyStaged(file, stage, input.signal);
        if ((downloaded += verified.size) > 2 * 1024 ** 3)
          throw error(
            400,
            "This installation exceeds the 2 GB total size limit.",
          );
        return inspect(file.stagedPath, file.path);
      },
      input.signal,
    );
    for (const { warning } of candidates) if (warning) warnings.push(warning);
  }
  function preview(raw) {
    const task = preparePreview(raw);
    previews.add(task);
    task.then(
      () => previews.delete(task),
      () => previews.delete(task),
    );
    return task;
  }
  async function matchesClientRequirements(input, target, parents, files) {
    const { loader, signal } = input;
    if (!["forge", "neoforge"].includes(loader)) return true;
    if (parents.some((dep) => dep.requirement)) {
      const { ids } = await inspectForgeDependency(target, input);
      if (
        ids.length !== 1 ||
        parents.some((dep) => dep.requirement && ids[0] !== dep.requirement.id)
      )
        return false;
    }
    for (const dep of parents) {
      const parent = files.find((file) => file.path === dep.parentPath);
      const source = parent?.installedPath
        ? await safePath(serverDir, parent.installedPath)
        : parent?.stagedPath;
      if (
        !source ||
        !(await installedDependencySatisfies(source, target, {
          loader,
          signal,
          includeClient: true,
        }))
      )
        return false;
    }
    return true;
  }
  // Limit linked updates to verified, active client copies. Resolve each
  // offer just as in AutoModpack, including any alternate catalog identity.
  async function clientUpdates(
    { input, inventorySnapshot, identified },
    dependencies,
    stage,
    result,
  ) {
    const { signal } = input;
    const requests = new Map();
    const byPath = new Map(identified.items.map((item) => [item.path, item]));
    for (const dep of dependencies) {
      // Another selected mod may require this project on the server.
      if (projectFiles(result.files, dep).length) continue;
      const matches = projectFiles(identified.items, dep);
      const item = matches.length === 1 && byPath.get(matches[0].path);
      if (!item?.sha512 || item.active === false || item.duplicates?.length) {
        result.warnings.push(dep.warning);
        continue;
      }
      if (!requests.has(item)) requests.set(item, []);
      requests.get(item).push(dep);
    }
    if (!requests.size) return;
    if (requests.size > 50)
      throw error(
        400,
        "This selection includes more than 50 AutoModpack updates. Review fewer mods together.",
      );
    await checkUpdates(input, [...requests.keys()], result.warnings);
    const clientStage = path.join(stage, "automodpack");
    await fs.mkdir(clientStage);
    const roots = [],
      releases = [];
    let bytes = 0;
    for (const [item, parents] of requests) {
      signal.throwIfAborted();
      if (item.updateCheck !== "checked") {
        result.warnings.push(
          `Could not verify an AutoModpack update for ${item.path}. Review it in AutoModpack → Mods.`,
        );
        continue;
      }
      if (!item.update) continue;
      const { platform, projectId } = item.updateSource ?? item;
      const root = {
        ...input,
        platform,
        projectId,
        versionId: item.update.id,
        replacePath: item.path,
      };
      if (
        parents.some(
          (dep) =>
            dep.pinnedVersion &&
            (platform !== dep.platform || root.versionId !== dep.pinnedVersion),
        )
      ) {
        result.warnings.push(
          `Left ${item.path} unchanged because a mod requires a specific client release.`,
        );
        continue;
      }
      const found = await provider(platform);
      const rootStage = path.join(clientStage, `item-${roots.length}`);
      await fs.mkdir(rootStage, { recursive: true });
      const release = await found.resolve({ ...root, stage: rootStage });
      if (release.archive || release.files?.length !== 1)
        throw error(
          409,
          `Could not verify a single replacement for ${item.path}.`,
        );
      const [file] = release.files;
      const target = path.join(rootStage, `client-${randomUUID()}.jar`);
      if ((bytes += file.size ?? maxPackageFileSize) > 2 * 1024 ** 3)
        throw error(
          400,
          "This installation exceeds the 2 GB total size limit.",
        );
      // A side check may already have fetched this exact release. Reuse
      // only matching verified bytes, never a filename or project title.
      const inspected = parents
        .map((dep) => dep.requirement?.file)
        .find(
          (candidate) =>
            candidate?.stagedPath &&
            isDeepStrictEqual(
              strongestHash(candidate.hashes),
              strongestHash(file.hashes),
            ),
        );
      if (inspected)
        await fs.copyFile(
          inspected.stagedPath,
          target,
          fs.constants.COPYFILE_EXCL,
        );
      else
        await downloadVerified(file, target, found.downloadHosts, request, {
          signal,
          curseforgeKey: key,
        });
      file.stagedPath = target;
      await verifyStaged(file, rootStage, signal);
      if (
        !(await matchesClientRequirements(input, target, parents, result.files))
      ) {
        result.warnings.push(
          `Could not verify that the newer version of ${item.path} meets all client requirements. Review it in AutoModpack → Mods.`,
        );
        continue;
      }
      roots.push(root);
      releases.push(release);
    }
    if (roots.length)
      return {
        roots,
        releases,
        stage: clientStage,
        inventorySnapshot,
        identified,
      };
  }
  async function preparePreview(raw) {
    if (closing) throw error(503, "Launchpad is shutting down.");
    if (active || preparingInstall || removal.busy || activation.busy)
      throw error(
        409,
        "Wait for the current Launchpad installation to finish.",
      );
    for (const [id, plan] of plans) {
      if (Date.parse(plan.expiresAt) < Date.now()) {
        await fs.rm(await privatePath(id), { recursive: true, force: true });
        plans.delete(id);
      }
    }
    if (plans.size >= 8) await cancelPreview(plans.keys().next().value);
    const bulk = raw.updates !== undefined;
    if (
      bulk &&
      (!Array.isArray(raw.updates) ||
        !raw.updates.length ||
        raw.updates.length > 50 ||
        raw.type === "modpack")
    )
      throw error(
        400,
        "Choose between one and 50 installed mods, plugins, or datapacks to update.",
      );
    const roots = bulk
      ? raw.updates.map((value) => {
          if (!value || typeof value.replacePath !== "string")
            throw error(400, "Each update must identify its installed file.");
          return {
            ...selection(
              {
                type: raw.type,
                target: raw.target,
                gameVersion: raw.gameVersion,
                loader: raw.loader,
                platform: value.platform,
                projectId: value.projectId,
                versionId: value.versionId,
                signal: raw.signal,
              },
              true,
            ),
            replacePath: safeInstallPath(value.replacePath),
          };
        })
      : [{ ...selection(raw, true), replacePath: raw.replacePath }];
    const input = roots[0];
    input.signal.throwIfAborted();
    await assertCompatibility(input);
    const planId = randomUUID();
    const stage = await privatePath(planId);
    await fs.mkdir(stage);
    let clientInventory;
    const clients = () =>
      (clientInventory ??= (async () => {
        const { gameVersion, loader, signal } = input;
        const target = {
          type: "mod",
          target: "automodpack",
          gameVersion,
          loader,
          signal,
        };
        return {
          input: target,
          inventorySnapshot: await snapshotInventory(
            "mod",
            signal,
            target.target,
          ),
          identified: await installed(target, "exact"),
        };
      })());
    async function reviewTarget(roots, bulk, stage, client) {
      const input = roots[0];
      const found = await provider(input.platform);
      const rootKeys = roots.map(
        (value) => `${value.platform}:${value.projectId}`,
      );
      if (new Set(rootKeys).size !== roots.length)
        throw error(
          400,
          "Choose each installed project only once in an update review.",
        );
      // Capture before identification: new paths must not silently expand an
      // approved replacement, even when another client uploads the same project.
      const inventorySnapshot =
        client?.inventorySnapshot ??
        (await snapshotInventory(input.type, input.signal, input.target));
      const identified =
        client?.identified ??
        (input.type === "modpack"
          ? { items: [], warnings: [] }
          : await installed(input, "exact"));
      const local = identified.items;
      let shared;
      if (input.target === "automodpack" && input.type === "mod") {
        let loading;
        const alternatives = new Map();
        shared = {
          rootKeys: new Set(rootKeys),
          alternatives(platform) {
            if (!alternatives.has(platform)) {
              const candidates = shared.items.filter(
                (item) =>
                  inCatalog(item, platform).platform !== platform &&
                  item.sha512,
              );
              alternatives.set(
                platform,
                mapReview(
                  candidates,
                  async (item) => {
                    try {
                      const metadata = await inspectForgeDependency(
                        await safePath(serverDir, item.path),
                        input,
                      );
                      if (
                        metadata.ids.length &&
                        (await shared.includes(item, input.loader))
                      )
                        return { item, metadata };
                    } catch {
                      input.signal.throwIfAborted();
                    }
                    return null;
                  },
                  input.signal,
                ).then((rows) => rows.filter(Boolean)),
              );
            }
            return alternatives.get(platform);
          },
          load: () =>
            (loading ??= (async () => {
              shared.inventorySnapshot = await snapshotInventory(
                "mod",
                input.signal,
                "server",
              );
              const sources = await readAutoModpackSources({
                serverDir,
                safePath,
                signal: input.signal,
              });
              shared.sourcesSnapshot = sources.snapshot;
              shared.warnings = sources.warnings;
              shared.includes = sources.includes;
              const regular = await installed(
                { ...input, target: "server" },
                "exact",
              );
              shared.items = regular.items.filter(
                (item) => item.active !== false,
              );
            })()),
        };
      }
      for (const root of roots) {
        if (
          bulk &&
          !projectFiles(local, root).some(
            (item) => item.path === root.replacePath,
          )
        )
          throw error(
            409,
            `The installed file ${root.replacePath} could not be verified as this project. ${identified.warnings.join(" ")} Refresh installed files.`,
          );
      }
      let resolvedFileCount = 0;
      const trees = await mapReview(
        roots,
        async (root, index) => {
          const rootStage = bulk ? path.join(stage, `item-${index}`) : stage;
          if (bulk && !client) await fs.mkdir(rootStage);
          const tree = await resolveTree(
            root,
            rootStage,
            local,
            shared,
            clients,
            client?.releases[index],
          );
          if (bulk && tree.archive)
            throw error(
              400,
              "Modpacks require their own clean installation review.",
            );
          resolvedFileCount += tree.files.length;
          if (resolvedFileCount > 10000)
            throw error(400, "This update selection contains too many files.");
          return tree;
        },
        input.signal,
      );
      const result = trees[0];
      const reusedDependencies = [
        ...new Map(
          trees
            .flatMap((tree) => tree.reusedDependencies)
            .map((item) => [item.path, item]),
        ).values(),
      ];
      const sharedReview = reusedDependencies.length
        ? {
            reusedDependencies,
            sharedInventorySnapshot: shared.inventorySnapshot,
            sharedSourcesSnapshot: shared.sourcesSnapshot,
          }
        : {};
      if (bulk) {
        const files = new Map(),
          versions = new Map();
        for (const tree of trees)
          for (const file of tree.files) {
            const project = `${file.platform}:${file.projectId}`;
            if (
              versions.has(project) &&
              versions.get(project) !== file.versionId
            )
              throw error(
                409,
                "Selected updates require conflicting versions of the same dependency. Update these projects separately after resolving their requirements.",
              );
            versions.set(project, file.versionId);
            const folded = file.path.toLowerCase(),
              previous = files.get(folded);
            if (
              previous &&
              (previous.platform !== file.platform ||
                previous.projectId !== file.projectId ||
                previous.versionId !== file.versionId ||
                JSON.stringify(strongestHash(previous.hashes)) !==
                  JSON.stringify(strongestHash(file.hashes)))
            )
              throw error(
                409,
                "Selected updates resolve to conflicting destination files.",
              );
            if (!previous) files.set(folded, file);
          }
        result.files = [...files.values()];
        result.title = `${roots.length} content updates`;
        result.versionName = "Reviewed together";
        result.warnings = trees.flatMap((tree) => tree.warnings);
        result.unavailableDependencies = trees.flatMap(
          (tree) => tree.unavailableDependencies,
        );
        result.recoveredDependencies = new Set(
          trees.flatMap((tree) => [...tree.recoveredDependencies]),
        );
      }
      result.warnings.push(...identified.warnings);
      result.warnings.push(...(shared?.warnings ?? []));
      if (result.archive) {
        const pack = await unpackPack(result, input, stage);
        result.files.push(
          ...pack.files.map((file) => ({
            ...file,
            platform: input.platform,
            projectId: input.projectId,
            versionId: input.versionId,
            title: result.title,
            iconUrl: result.iconUrl,
            author: result.author,
            authorLinks: result.authorLinks,
            versionName: result.versionName,
            type: input.type,
            hosts: file.hosts ?? found.downloadHosts,
          })),
        );
        result.warnings.push(...pack.warnings);
        result.loaderInstall = pack.loaderInstall ?? result.loaderInstall;
      }
      let runtime;
      if (input.type === "modpack") {
        runtime = await resolvePackRuntime(result.loaderInstall, input);
        const accepted = [];
        for (const file of result.files) {
          if (await protectedPackPath(file.path))
            result.warnings.push(
              `Skipped ${file.path}: supplied by the verified runtime.`,
            );
          else accepted.push(file);
        }
        result.files = accepted;
      }
      if (!result.files.length || result.files.length > 10000)
        throw error(
          400,
          "This selection contains no supported server files or too many files.",
        );
      const paths = new Set();
      for (const file of result.files) {
        file.path = safeInstallPath(file.path);
        const folded = file.path.toLowerCase();
        if (
          paths.has(folded) ||
          [...paths].some(
            (existing) =>
              folded.startsWith(existing + "/") ||
              existing.startsWith(folded + "/"),
          )
        )
          throw error(
            400,
            "The package resolves to conflicting destination paths.",
          );
        paths.add(folded);
        if (!file.stagedPath) {
          strongestHash(file.hashes);
          checkedProviderUrl(file.url, file.hosts);
        }
      }
      const compared = await mapReview(
        result.files,
        async (file) => {
          if (input.type === "modpack") {
            return {
              file: {
                ...file,
                expected: null,
                previous: null,
                action: "install",
              },
            };
          }
          const matches = projectFiles(local, file);
          if (matches.length > 1)
            throw error(
              409,
              `Multiple installed files match this project: ${matches.map((item) => item.path).join(", ")}. Remove the duplicate before updating.`,
            );
          if (
            matches[0] &&
            result.recoveredDependencies.has(
              `${file.platform}:${file.projectId}`,
            ) &&
            matches[0].versionId !== file.versionId
          )
            throw error(
              409,
              `${file.title} is already installed at a different version. This project's dependency link needs correction; Launchpad cannot safely replace the installed dependency automatically.`,
            );
          let oldPath = matches[0]?.path;
          const selectedRoot = roots.find(
            (root) =>
              root.platform === file.platform &&
              root.projectId === file.projectId,
          );
          if (selectedRoot?.replacePath) {
            if (oldPath !== selectedRoot.replacePath)
              throw error(
                409,
                `The selected installed file could not be verified as this project. ${identified.warnings.length ? identified.warnings.join(" ") + " " : ""}Refresh installed files.`,
              );
            oldPath = selectedRoot.replacePath;
          }
          // Updating an inactive mod keeps the new release inactive too.
          if (
            canActivateContent(input) &&
            matches[0]?.active === false &&
            /\.(?:jar|zip)$/i.test(file.path)
          )
            file.path += ".disabled";
          const target = await safePath(serverDir, file.path);
          const current = await statOrNull(target);
          if (client && current && oldPath !== file.path)
            throw error(
              409,
              `Another file already occupies ${file.path}. Review it in AutoModpack before updating.`,
            );
          if (current && !current.isFile())
            throw error(
              409,
              `The destination ${file.path} is not a regular file.`,
            );
          const [algorithm, requiredHash] = strongestHash(file.hashes);
          const currentHashes = current
            ? await fileHashes(target, ["sha512", algorithm], input.signal)
            : null;
          const expected = currentHashes?.sha512 ?? null;
          let previous = null;
          let previousHashes = null;
          if (oldPath && oldPath !== file.path) {
            previousHashes = await fileHashes(
              await safePath(serverDir, oldPath),
              ["sha512", algorithm],
              input.signal,
            );
            previous = {
              path: oldPath,
              sha512: previousHashes.sha512,
            };
          }
          if (
            matches[0] &&
            (previous?.sha512 ?? expected) !== matches[0].sha512
          )
            throw error(
              409,
              "The installed file changed after identification. Refresh installed files and review the update again.",
            );
          // Compare bytes, not names or version labels. A verified package may
          // have been renamed locally; keep it in place when the provider's
          // destination is absent so the update cannot create a duplicate JAR.
          const existingPath = previous && !current ? previous.path : file.path;
          const existingHash =
            previous && !current ? previous.sha512 : expected;
          if (existingHash && (!previous || !current)) {
            const actualHash = (
              previous && !current ? previousHashes : currentHashes
            )[algorithm];
            if (actualHash === requiredHash) {
              // Retain both the existing file and absent destination snapshots
              // for the final pre-mutation check, even though neither is listed
              // as a change or passed to the download/promotion loops.
              return {
                unchanged: true,
                file: {
                  ...file,
                  expected,
                  previous,
                  installedPath: existingPath,
                  installedHash: existingHash,
                },
              };
            }
          }
          if (file.preserveInstalled)
            throw error(
              409,
              `${file.path} changed since its dependency requirements were checked. Review the installation again.`,
            );
          return {
            file: {
              ...file,
              author: file.author || matches[0]?.author,
              authorLinks: file.authorLinks || matches[0]?.authorLinks,
              addedAt: matches[0]?.addedAt,
              expected,
              previous,
              action: expected || previous ? "replace" : "install",
            },
          };
        },
        input.signal,
      );
      const files = compared
        .filter((value) => !value.unchanged)
        .map((value) => value.file);
      const unchanged = compared
        .filter((value) => value.unchanged)
        .map((value) => value.file);
      result.files = [...files, ...unchanged];
      // Promotion recycles each original immediately before writing its new
      // file. An original claimed by another item must never remove an output
      // already installed earlier in the same review (or an unchanged file).
      const claimedPaths = new Map();
      for (const file of result.files)
        for (const relative of [
          file.path,
          file.previous?.path,
          file.installedPath,
        ].filter(Boolean)) {
          const folded = relative.toLowerCase();
          if (claimedPaths.has(folded) && claimedPaths.get(folded) !== file)
            throw error(
              409,
              `Selected files have overlapping installation and replacement paths (${relative}). Resolve the conflicting package filenames before installing.`,
            );
          claimedPaths.set(folded, file);
        }
      await verifyModReplacements(input, stage, local, files, result.warnings);
      await inspectUnavailableDependencies(result, input, stage);
      return {
        result,
        files,
        unchanged,
        runtime,
        review: { input, inventorySnapshot, ...sharedReview },
        clientDependencies: trees.flatMap((tree) => tree.clientDependencies),
      };
    }
    try {
      const { result, files, unchanged, runtime, review, clientDependencies } =
        await reviewTarget(roots, bulk, stage);
      if (clientDependencies.length && files.length) {
        const client = await clientUpdates(
          await clients(),
          clientDependencies,
          stage,
          result,
        );
        if (client) {
          const linked = await reviewTarget(
            client.roots,
            true,
            client.stage,
            client,
          );
          // A client dependency cannot reuse a server file that this same
          // transaction replaces, or install a second copy of a new library.
          const changing = new Set(
            files.flatMap((file) => [file.path, file.previous?.path]),
          );
          if (
            linked.review.reusedDependencies?.some((item) =>
              changing.has(item.path),
            ) ||
            linked.files.some((file) => projectFiles(files, file).length)
          ) {
            result.warnings.push(
              "The client updates share dependencies with these server changes. Review them in AutoModpack after updating the server mods.",
            );
          } else {
            files.push(...linked.files);
            unchanged.push(...linked.unchanged);
            review.clientReview = linked.review;
            result.warnings.push(...linked.result.warnings);
            result.unavailableDependencies.push(
              ...linked.result.unavailableDependencies,
            );
            result.bundledDependencies.push(
              ...linked.result.bundledDependencies,
            );
            if (files.length + unchanged.length > 10000)
              throw error(
                400,
                "This update selection contains too many files.",
              );
            if (
              files.reduce((total, file) => total + (file.size ?? 0), 0) >
              2 * 1024 ** 3
            )
              throw error(
                400,
                "This installation exceeds the 2 GB total size limit.",
              );
          }
        }
      }
      await assertReviewedInventory(review, input.signal);
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const plan = {
        id: planId,
        stage,
        files,
        unchanged,
        ...review,
        title: result.title,
        url: result.url,
        iconUrl: result.iconUrl,
        author:
          result.author ||
          receipts.find(
            (item) =>
              item.pack &&
              item.platform === input.platform &&
              item.projectId === input.projectId,
          )?.author,
        authorLinks:
          result.authorLinks ||
          receipts.find(
            (item) =>
              item.pack &&
              item.platform === input.platform &&
              item.projectId === input.projectId,
          )?.authorLinks,
        versionName: result.versionName,
        warnings: [...new Set(result.warnings)],
        unavailableDependencies: result.unavailableDependencies,
        bundledDependencies: result.bundledDependencies.filter((dependency) =>
          files.some((file) => file.path === dependency.bundledWith),
        ),
        loaderInstall: result.loaderInstall,
        runtime,
        expiresAt,
      };
      input.signal.throwIfAborted();
      if (files.length) plans.set(planId, plan);
      else {
        await fs.rm(stage, { recursive: true, force: true });
        // Empty reviews need no staging or install-plan slot. Keep only a few
        // recent IDs so an attempted confirmation receives a useful error.
        noOpReviews.set(planId, Date.parse(expiresAt));
        while (noOpReviews.size > 4)
          noOpReviews.delete(noOpReviews.keys().next().value);
      }
      return {
        planId,
        title: plan.title,
        versionName: plan.versionName,
        unchangedCount: unchanged.length,
        files: files.map((file) => ({
          path: file.path,
          size: file.size,
          action: file.action,
          previousPath: file.previous?.path,
        })),
        warnings: plan.warnings,
        unavailableDependencies: plan.unavailableDependencies,
        bundledDependencies: plan.bundledDependencies,
        loaderInstall: plan.loaderInstall ?? null,
        ...(input.type === "modpack"
          ? {
              cleanInstall: true,
              hasExistingContent: (await fs.readdir(serverDir)).length > 0,
              runtime: plan.runtime,
              summary: {
                fileCount: files.length,
                totalBytes: files.reduce(
                  (sum, file) => sum + (Number(file.size) || 0),
                  0,
                ),
              },
            }
          : {}),
        expiresAt,
      };
    } catch (cause) {
      await fs.rm(await privatePath(planId), { recursive: true, force: true });
      throw cause;
    }
  }
  async function promote(plan, job) {
    if (plan.input.type === "modpack") return promotePack(plan, job);
    {
      lifetime.signal.throwIfAborted();
      const { status } = await assertCompatibility(plan.input);
      await assertPackRuntime(plan.loaderInstall);
      lifetime.signal.throwIfAborted();
      const previousReceipts = [...receipts];
      const recovered = [],
        promoted = [];
      // Validate the entire reviewed snapshot before making any server changes.
      await assertReviewedInventory(plan);
      for (const file of [...plan.files, ...plan.unchanged]) {
        const target = await safePath(serverDir, file.path);
        const stat = await statOrNull(target);
        if ((stat ? await fileHash(target) : null) !== file.expected)
          throw error(
            409,
            `${file.path} changed since review. Review the installation again.`,
          );
        if (
          file.previous &&
          (await fileHash(await safePath(serverDir, file.previous.path))) !==
            file.previous.sha512
        )
          throw error(
            409,
            `${file.previous.path} changed since review. Review the update again.`,
          );
      }
      try {
        await recovery.begin({
          job: { ...job },
          planId: plan.id,
          files: plan.files.map((file) => ({
            path: file.path,
            sha512: file.sha512,
          })),
          originals: plan.files.flatMap((file) =>
            [file.expected ? file.path : null, file.previous?.path].filter(
              Boolean,
            ),
          ),
          receipts: previousReceipts,
        });
        for (const file of plan.files) {
          job.message = `Installing ${file.path}`;
          for (const relative of [
            file.expected ? file.path : null,
            file.previous?.path,
          ].filter(Boolean)) {
            const item = await recycle(relative);
            recovered.push({ id: item.id, path: relative });
          }
          const relativeParent = path.posix.dirname(file.path);
          await fs.mkdir(
            await safePath(
              serverDir,
              relativeParent === "." ? "" : relativeParent,
            ),
            { recursive: true },
          );
          const target = await safePath(serverDir, file.path);
          const output = await fs.open(target, "wx");
          const identity = await output.stat(EXACT);
          promoted.push({ path: file.path, identity });
          try {
            const source = await fs.open(file.stagedPath, "r");
            try {
              for await (const chunk of source.createReadStream({
                autoClose: false,
              }))
                await output.writeFile(chunk);
              await output.sync();
            } finally {
              await source.close();
            }
          } finally {
            await output.close();
          }
          const sha512 = await fileHash(await safePath(serverDir, file.path));
          if (sha512 !== file.sha512)
            throw error(409, "An installed file failed verification.");
          replaceReceipts(
            receipts.filter(
              (item) =>
                item.path !== file.path && item.path !== file.previous?.path,
            ),
          );
          replaceReceipts([
            ...receipts,
            {
              path: file.path,
              sha512,
              platform: file.platform,
              projectId: file.projectId,
              versionId: file.versionId,
              versionName: file.versionName,
              title: file.title,
              iconUrl: file.iconUrl,
              author: file.author,
              authorLinks: file.authorLinks,
              url: file.projectUrl,
              type: file.type,
              addedAt: file.addedAt ?? fileAddedAt(identity),
              installedAt: new Date().toISOString(),
            },
          ]);
          const receipt = receipts.at(-1);
          if (receipt.platform)
            remember(identities, sha512, {
              value: identityFields(receipt),
              expiresAt: Date.now() + 10 * 60_000,
            });
          else identities.delete(sha512);
          // The next inventory hashes this changed file once. Do not attach a
          // post-verification stat to bytes that an external editor may change.
          fileCache.delete(file.path);
          job.completed++;
          installProgress.get(job)?.installed(job.completed, job.total);
        }
        await saveReceipts();
        const changes = new Map();
        for (const file of plan.files) {
          const kind =
            { mod: "Mod", plugin: "Plugin", datapack: "Datapack" }[file.type] ??
            "File";
          const verb = file.action === "replace" ? "updated" : "added";
          const key = `${kind} ${verb}`;
          if (!changes.has(key)) changes.set(key, { kind, verb, files: [] });
          changes.get(key).files.push(file.path);
        }
        for (const { kind, verb, files } of changes.values()) {
          try {
            await ctx.audit?.(
              `${kind}${files.length > 1 ? "s" : ""} ${verb}`,
              `${plan.title} ${plan.versionName}: ${files.join(", ")}.${verb === "updated" ? " Replaced files are retained in Recycle Bin." : ""}`,
            );
          } catch {
            // Audit persistence must not roll back a completed installation.
          }
        }
      } catch (cause) {
        const failure = contentFileChangeError(cause, status);
        const failures = [];
        for (const written of promoted.reverse()) {
          try {
            const current = await fs.lstat(
              await safePath(serverDir, written.path),
              EXACT,
            );
            if (
              !sameFile(current, written.identity) ||
              !current.isFile() ||
              current.isSymbolicLink()
            )
              throw new Error("The installed file was externally replaced.");
            await recycle(written.path);
          } catch {
            failures.push(written.path);
          }
        }
        for (const item of recovered.reverse()) {
          try {
            await restore(item.id);
          } catch {
            failures.push(item.path);
          }
        }
        replaceReceipts(previousReceipts);
        await saveReceipts().catch(() => {});
        if (failures.length)
          throw error(
            409,
            `${failure.message} Rollback needs attention for: ${[...new Set(failures)].join(", ")}. Preserved originals remain in Recycle Bin.`,
          );
        throw error(
          failure.status ?? 500,
          `${failure.message} Previous server files were restored.`,
        );
      }
    }
  }
  async function promotePack(plan, job) {
    {
      lifetime.signal.throwIfAborted();
      if ((await getServer()).status !== "offline")
        throw error(409, "Stop the server before installing a modpack.");
      const {
        status: _status,
        address: _address,
        ...previousConfiguration
      } = ctx.getConfiguration();
      const previousReceipts = [...receipts];
      const runtimeStage = path.join(plan.stage, "runtime");
      await fs.mkdir(runtimeStage);
      const runtime = await runtimeVersions.stage(plan.runtime, {
        stageDir: runtimeStage,
        javaPath: previousConfiguration.javaPath,
        signal: lifetime.signal,
        onProgress: (value) => {
          job.message = value.message;
          installProgress.get(job)?.runtime(value.completed, value.total);
        },
      });
      const runtimePaths = new Set(
        runtime.files.map((file) => file.path.toLowerCase()),
      );
      const packFiles = [];
      for (const file of plan.files) {
        if (runtimePaths.has(file.path.toLowerCase())) continue;
        const parent = path.posix.dirname(file.path);
        await fs.mkdir(
          await safePath(runtime.stageDir, parent === "." ? "" : parent),
          { recursive: true },
        );
        const target = await safePath(runtime.stageDir, file.path);
        await fs.copyFile(file.stagedPath, target, 1);
        if ((await fileHash(target)) !== file.sha512)
          throw error(
            409,
            "A staged pack file changed before installation. No server files were changed.",
          );
        runtime.files.push({ path: file.path });
        packFiles.push(file);
      }
      await prepareCleanSettings(runtime, ctx);
      await recovery.begin({
        job: { ...job },
        planId: plan.id,
        wholeRoot: true,
        files: await Promise.all(
          runtime.files.map(async (file) => ({
            path: file.path,
            sha512: await fileHash(await safePath(runtime.stageDir, file.path)),
          })),
        ),
        receipts: previousReceipts,
        configuration: previousConfiguration,
      });
      let configured = false;
      const clearCaches = () => {
        fileCache.clear();
        identities.clear();
        catalogLookups.clear();
        metadataCache?.clear();
        updateCache.clear();
        updateFailures.clear();
      };
      const packRecovery = await cleanInstall(runtime, {
        ...ctx,
        signal: lifetime.signal,
        onProgress: (value) => {
          job.message = value.message;
        },
        commit: async () => {
          configured = true;
          await ctx.applyConfiguration({
            ...runtime.configuration,
            mode: "live",
            minecraftVersion: runtime.summary.version,
          });
          const installedAt = new Date().toISOString();
          const previousPack = previousReceipts.find(
            (item) =>
              item.pack &&
              item.platform === plan.input.platform &&
              item.projectId === plan.input.projectId,
          );
          replaceReceipts(
            packFiles.map((file) => ({
              path: file.path,
              sha512: file.sha512,
              type: "modpack",
              packPlatform: plan.input.platform,
              packProjectId: plan.input.projectId,
              packVersionId: plan.input.versionId,
              installedAt,
            })),
          );
          replaceReceipts([
            ...receipts,
            {
              pack: true,
              type: "modpack",
              platform: plan.input.platform,
              projectId: plan.input.projectId,
              versionId: plan.input.versionId,
              title: plan.title,
              iconUrl: plan.iconUrl,
              author: plan.author,
              authorLinks: plan.authorLinks,
              url: plan.url,
              versionName: plan.versionName,
              path: "",
              addedAt: receiptAddedAt(previousPack, installedAt),
              installedAt,
            },
          ]);
          await saveReceipts();
          clearCaches();
        },
        rollback: async () => {
          replaceReceipts(previousReceipts);
          clearCaches();
          const failures = [];
          try {
            await saveReceipts();
          } catch (cause) {
            failures.push(cause);
          }
          if (configured)
            try {
              await ctx.applyConfiguration(previousConfiguration);
            } catch (cause) {
              failures.push(cause);
            }
          if (failures.length)
            throw new AggregateError(
              failures,
              "Server settings could not be fully restored.",
            );
        },
      });
      Object.assign(job, packRecovery);
      job.completed = job.total;
      installProgress.get(job)?.finish();
      await ctx
        .audit?.(
          "Modpack installed",
          `${plan.title}: clean installation with ${plan.runtime.software} ${plan.runtime.build}. Previous server files are retained in Recycle Bin.`,
          "file",
        )
        .catch(() => {});
    }
  }
  async function install(input) {
    if (closing) throw error(503, "Launchpad is shutting down.");
    if (recoveryRequired)
      throw error(
        409,
        "Resolve the interrupted Launchpad installation before installing content.",
      );
    if (input?.confirmed !== true)
      throw error(
        400,
        "Review the exact file changes and confirm the installation first.",
      );
    if (active || preparingInstall || removal.busy || activation.busy)
      throw error(409, "Another Launchpad installation is already running.");
    if ((noOpReviews.get(input?.planId) ?? 0) > Date.now())
      throw error(
        409,
        "All reviewed files are already up to date. No installation is needed.",
      );
    const plan = plans.get(input?.planId);
    if (!plan || Date.parse(plan.expiresAt) < Date.now())
      throw error(
        409,
        "This review expired. Review the version again before installing.",
      );
    const isModpack = plan.input.type === "modpack";
    if (isModpack && input.cleanInstall !== true)
      throw error(
        400,
        "Confirm the clean installation: all current server files, including worlds, mods and configuration, will be removed.",
      );
    if (
      plan.unavailableDependencies?.length &&
      input.acknowledgedUnavailableDependencies !== true
    )
      throw error(
        400,
        "Review the unavailable required dependencies and confirm that you will manage them yourself before installing.",
      );
    preparingInstall = true;
    notifyBusy();
    // Claim the review synchronously before status validation yields. A close
    // or Back request may dispose unclaimed reviews, never an accepted stage.
    plan.reserved = true;
    try {
      const { status } = await getServer();
      if (isModpack) {
        if (status !== "offline")
          throw error(409, "Stop the server before installing a modpack.");
      } else assertContentChangeStatus(status);
      lifetime.signal.throwIfAborted();
    } catch (cause) {
      plan.reserved = false;
      preparingInstall = false;
      notifyBusy();
      throw cause;
    }
    backgroundChecks.clear();
    plans.delete(plan.id);
    const job = {
      id: randomUUID(),
      planId: plan.id,
      status: "queued",
      cancellable: true,
      message: "Preparing verified downloads…",
      completed: 0,
      total: plan.files.length,
      createdAt: new Date().toISOString(),
    };
    installProgress.set(
      job,
      createInstallProgress(job, plan.files, { modpack: isModpack }),
    );
    jobs.set(job.id, job);
    lastJob = job.id;
    for (const [id, previous] of jobs) {
      if (jobs.size <= 30) break;
      if (id !== lastJob && ["completed", "failed"].includes(previous.status))
        jobs.delete(id);
    }
    const controller = new AbortController();
    activeController = controller;
    const withInstallationMutation = isModpack
      ? withMinecraftMutation
      : withContentMutation;
    let operation;
    try {
      operation = withInstallationMutation(async () => {
        job.status = "running";
        let failedFile;
        let outcome,
          phase = "verify",
          retained = false;
        try {
          // Runs under the shared mutation lock on initial confirmation and
          // every download retry; promotion checks again after downloads.
          await assertReviewedInventory(plan);
          let downloaded = 0;
          let transferFailure = null,
            verifiedCount = 0;
          try {
            await parallelTransfers(
              plan.files,
              async (file, index, signal) => {
                let filePhase = "verify";
                try {
                  signal.throwIfAborted();
                  if (!file.stagedPath) {
                    filePhase = "download";
                    const destination = path.join(
                      plan.stage,
                      `download-${index}`,
                    );
                    await downloadVerified(
                      file,
                      destination,
                      file.hosts,
                      request,
                      {
                        signal,
                        curseforgeKey: key,
                        onBytes: (bytes) =>
                          installProgress.get(job)?.downloaded(index, bytes),
                      },
                    );
                    file.stagedPath = destination;
                  }
                  filePhase = "verify";
                  const verified = await verifyStaged(file, plan.stage, signal);
                  downloaded += verified.size;
                  if (
                    downloaded >
                    (plan.input.type === "modpack" ? 4 : 2) * 1024 ** 3
                  )
                    throw error(
                      400,
                      `This installation exceeds the ${plan.input.type === "modpack" ? 4 : 2} GB total size limit.`,
                    );
                  file.sha512 = verified.sha512;
                  installProgress.get(job)?.staged(index);
                  job.message = `Verified ${++verifiedCount} of ${plan.files.length} files…`;
                } catch (cause) {
                  transferFailure ??= { path: file.path, phase: filePhase };
                  throw cause;
                }
              },
              controller.signal,
            );
          } catch (cause) {
            failedFile = transferFailure?.path;
            phase = transferFailure?.phase ?? "verify";
            throw cause;
          }
          controller.signal.throwIfAborted();
          phase = "promote";
          job.cancellable = false;
          await promote(plan, job);
          await recovery.commit();
          removal.invalidate();
          installProgress.get(job)?.finish();
          outcome = {
            status: "completed",
            message: `${plan.title} installed. Replaced files remain recoverable in Recycle Bin.`,
          };
        } catch (cause) {
          if (recovery.get()) {
            const restored = await reconcileInstallation({ publish: false });
            if (!restored.ok) {
              recoveryRequired = true;
              job.recoveryRequired = true;
              job.retainedRecoveryPath = restored.job.retainedRecoveryPath;
              cause.message += ` Recovery needs attention. ${restored.job.message}`;
            }
          }
          if (
            phase === "download" &&
            !closing &&
            !lifetime.signal.aborted &&
            !controller.signal.aborted &&
            (cause.status === undefined ||
              cause.status === 429 ||
              cause.status >= 500) &&
            !/checksum|size|redirect|unsupported host|allowed host|ZIP|signature/i.test(
              cause.message,
            )
          ) {
            plan.reserved = false;
            plan.expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
            plans.set(plan.id, plan);
            retained = true;
          }
          outcome = {
            status: "failed",
            cancelled: controller.signal.aborted && !closing,
            error:
              phase !== "promote" && failedFile
                ? `${failedFile}: ${cause.message}`
                : cause.message,
            message:
              phase !== "promote" && failedFile
                ? `${failedFile}: ${cause.message}`
                : cause.message,
            retryable: retained,
            ...(retained
              ? {
                  planId: plan.id,
                  expiresAt: plan.expiresAt,
                  retryInput: {
                    planId: plan.id,
                    confirmed: true,
                    ...(input.cleanInstall === true
                      ? { cleanInstall: true }
                      : {}),
                    ...(input.acknowledgedUnavailableDependencies === true
                      ? { acknowledgedUnavailableDependencies: true }
                      : {}),
                  },
                }
              : {}),
          };
        } finally {
          job.message = "Finishing installation cleanup…";
          try {
            if (!retained && !recoveryRequired)
              await fs.rm(await privatePath(plan.id), {
                recursive: true,
                force: true,
              });
          } catch {
            // A leftover private stage must not keep the completed job active.
          }
        }
        return outcome;
      });
    } catch (cause) {
      plan.reserved = false;
      plans.set(plan.id, plan);
      jobs.delete(job.id);
      lastJob = terminal?.get()?.id ?? null;
      preparingInstall = false;
      notifyBusy();
      activeController = null;
      throw cause;
    }
    active = Promise.resolve(operation).then(
      async (outcome) => {
        const final = {
          ...job,
          ...outcome,
          finishedAt: new Date().toISOString(),
          cancellable: false,
        };
        if (final.status === "failed")
          await ctx
            .audit?.("Content installation failed", final.error, "file")
            .catch(() => {});
        let saved = false;
        await terminal
          ?.save(final)
          .then(() => {
            saved = true;
          })
          .catch(() => {});
        recovery?.release();
        if (
          saved &&
          !recoveryRequired &&
          recovery?.get()?.state === "committed"
        )
          await recovery.clear();
        active = null;
        activeController = null;
        Object.assign(job, final);
        notifyBusy();
      },
      async (cause) => {
        const final = {
          ...job,
          status: "failed",
          error: cause.message,
          message: cause.message,
          finishedAt: new Date().toISOString(),
        };
        await ctx
          .audit?.("Content installation failed", cause.message, "file")
          .catch(() => {});
        await terminal?.save(final).catch(() => {});
        active = null;
        activeController = null;
        Object.assign(job, final);
        notifyBusy();
      },
    );
    preparingInstall = false;
    notifyBusy();
    return { job: { ...job } };
  }
  async function cancelPreview(id) {
    const plan = plans.get(id);
    if (plan && !plan.reserved) {
      plans.delete(id);
      await fs.rm(await privatePath(id), { recursive: true, force: true });
    }
    noOpReviews.delete(id);
    return { ok: true };
  }
  const api = {
    isBusy: () =>
      Boolean(active || preparingInstall || removal.busy || activation.busy),
    isRecoveryRequired: () => recoveryRequired,
    resolveRecovery: () => withMinecraftMutation(reconcileInstallation),
    async cancelInstall(id) {
      const job = jobs.get(id);
      if (!job || id !== lastJob || !activeController)
        throw error(404, "This installation is no longer running.");
      if (!job.cancellable)
        throw error(
          409,
          "Installation is committing server files and must finish safely.",
        );
      job.cancellable = false;
      activeController.abort(
        error(409, "Installation cancelled. No server files were changed."),
      );
      return { job: publicJob(job) };
    },
    config,
    async settings(input) {
      const value = input?.curseforgeApiKey;
      if (
        typeof value !== "string" ||
        value.length > 500 ||
        /[\r\n\0]/.test(value)
      )
        throw error(
          400,
          "Enter a valid CurseForge API key, or leave it empty to remove the saved key.",
        );
      if (!ctx.platformConfig?.set)
        throw error(400, "Provider key storage is unavailable.");
      await ctx.platformConfig.set({ curseforgeApiKey: value.trim() || null });
      await ctx
        .audit?.(
          value.trim()
            ? "CurseForge API key saved"
            : "CurseForge API key removed",
          "Launchpad provider settings updated.",
          "server",
        )
        .catch(() => {});
      identities.clear();
      catalogLookups.clear();
      backgroundChecks.clear();
      metadataCache?.clear();
      updateCache.clear();
      versionCache.clear();
      updateFailures.clear();
      catalogCache.clear();
      return config();
    },
    async search(input) {
      input = selection(input);
      const found = await provider(input.platform);
      if (!found.types.includes(input.type))
        throw error(400, "This provider does not support this content type.");
      if (
        input.sort !== undefined &&
        input.sort !== "" &&
        (typeof input.sort !== "string" ||
          !sorts.has(input.sort) ||
          !found.sortOptions?.some((option) => option.id === input.sort))
      )
        throw error(400, "Choose a sort order supported by this provider.");
      input.sort ||= undefined;
      try {
        input.categories = categoryIds(input.categories, input.type);
      } catch (cause) {
        throw error(400, cause.message);
      }
      if (
        input.categories.length &&
        (!["mod", "resourcepack", "shader"].includes(input.type) ||
          !["modrinth", "curseforge"].includes(input.platform))
      )
        throw error(
          400,
          "Category filters are available for Modrinth and CurseForge mods.",
        );
      const cacheKey = JSON.stringify([
        input.platform,
        input.target,
        input.type,
        input.query,
        input.gameVersion,
        input.loader,
        input.sort,
        input.categories.join(","),
        input.offset,
        input.limit,
      ]);
      return catalogCache.read(
        cacheKey,
        (signal) => found.search({ ...input, signal }),
        {
          signal: input.signal,
          refresh: enabled(input.refresh),
        },
      );
    },
    async versions(input) {
      input = selection(input);
      return {
        versions: (await (await provider(input.platform)).versions(input)).map(
          publicVersion,
        ),
      };
    },
    installed,
    preview,
    previewUpdates: (input) => {
      if (!input || !Array.isArray(input.updates))
        throw error(400, "Choose installed content updates to review.");
      return preview(input);
    },
    install,
    snapshotInstalled: () => [...receipts],
    clearInstalled: async () => {
      removal.invalidate();
      metadataCache?.clear();
      replaceReceipts([]);
      backgroundChecks.clear();
      await saveReceipts();
      fileCache.clear();
      identities.clear();
      catalogLookups.clear();
      updateCache.clear();
      updateFailures.clear();
    },
    restoreInstalled: async (value) => {
      removal.invalidate();
      metadataCache?.clear();
      replaceReceipts([...value]);
      backgroundChecks.clear();
      await saveReceipts();
      fileCache.clear();
      identities.clear();
      catalogLookups.clear();
      updateCache.clear();
      updateFailures.clear();
    },
    cancelPreview,
    cancelRemovalPreview: removal.cancel,
    async dismissJob(id) {
      const job = jobs.get(id);
      if (job?.recoveryRequired)
        throw error(
          409,
          "Resolve installation recovery before dismissing its status.",
        );
      if (job && ["completed", "failed"].includes(job.status)) {
        job.dismissed = true;
        await terminal?.dismiss(id);
      }
      return { ok: true };
    },
    async duplicateCheck({
      path: originalPath,
      sha512,
      signal = lifetime.signal,
    }) {
      signal = AbortSignal.any([lifetime.signal, signal]);
      signal.throwIfAborted();
      if (!/^mods\/[^/\\]+\.jar$/i.test(originalPath ?? "") || !sha512)
        return { duplicates: [], warnings: [] };
      const known =
        identities.get(sha512)?.value ??
        receipts.find((item) => item.sha512 === sha512 && item.platform);
      if (!known?.platform || !known.projectId)
        return {
          duplicates: [],
          warnings: [
            "The recycled mod could not be identified, so duplicates could not be checked.",
          ],
        };
      const current = await abortable(getServer(), signal);
      const warnings = [];
      const items = await scan("mod", signal, warnings, { isolated: true });
      await installedDetails(
        {
          type: "mod",
          loader: current.loader,
          gameVersion: current.gameVersion,
          signal,
        },
        items,
        warnings,
        "exact",
      );
      signal.throwIfAborted();
      return {
        duplicates: projectFiles(items, known)
          .filter((item) => item.path !== originalPath)
          .map(({ path, title }) => ({ path, title })),
        warnings,
      };
    },
    removalPreview: removal.preview,
    remove: removal.remove,
    setActive: activation.change,
    job(id) {
      if (!jobs.has(id))
        throw error(
          404,
          "This Launchpad job was not found for the selected server.",
        );
      return { job: publicJob(jobs.get(id)) };
    },
    async close() {
      closing = true;
      const stopped = error(
        503,
        "Launchpad closed before installation finished. No pending downloads will be installed.",
      );
      lifetime.abort(stopped);
      catalogCache.clear();
      activeController?.abort(stopped);
      await removal.close();
      await activation.close();
      await Promise.allSettled([...previews]);
      await active;
      await Promise.allSettled(
        [...backgroundChecks.values()].map((entry) => entry.task),
      );
      await terminal?.flush();
      await receiptWrites.catch(() => {});
      await metadataCache?.close();
      for (const [id] of plans)
        await fs
          .rm(await privatePath(id), { recursive: true, force: true })
          .catch(() => {});
      plans.clear();
      noOpReviews.clear();
    },
  };
  if (ctx.catalogOnly)
    return {
      config: api.config,
      search: api.search,
      versions: api.versions,
      settings: api.settings,
      close: api.close,
    };
  await pruneReceipts();
  return api;
}

import fs from "node:fs/promises";
import { EXACT } from "./file-identity.mjs";
import { randomUUID } from "node:crypto";
import { inspectInstalledMod } from "./launchpad-mod-metadata.mjs";
import { installedModVersionSatisfies } from "./launchpad-dependency-ranges.mjs";
import { launchpadError as error } from "./launchpad-network.mjs";
import {
  assertContentChangeStatus,
  autoModpackFolder,
  contentFileChangeError,
  contentFilePattern,
  contentTarget,
  isContentPath,
} from "./launchpad-target.mjs";

export function createModRemoval(ctx) {
  const plans = new Map(),
    pending = new Set(),
    metadata = new Map();
  let busy = false,
    closing = false;
  const track = (work) => {
    const task = Promise.resolve().then(work);
    pending.add(task);
    task.then(
      () => pending.delete(task),
      () => pending.delete(task),
    );
    return task;
  };
  const available = async (type = "mod") => {
    if (closing) throw error(503, "Launchpad is shutting down.");
    if (ctx.isBusy() || busy)
      throw error(409, "Wait for the current Launchpad operation to finish.");
    const current = await ctx.getServer();
    if (
      type === "mod" &&
      !["neoforge", "forge", "fabric", "quilt"].includes(current.loader)
    )
      throw error(
        400,
        "Choose a server with a supported mod loader before removing mods.",
      );
    return current;
  };
  const inventory = async (
    loader,
    inspect,
    type = "mod",
    folder = "mods",
    selectedPath,
    contentScope = "server",
  ) => {
    const directory = await ctx.safePath(ctx.serverDir, folder);
    const entries = await fs
      .readdir(directory, { withFileTypes: true })
      .catch((cause) => {
        if (cause.code === "ENOENT") return [];
        throw cause;
      });
    const candidates = entries.filter((entry) =>
      contentFilePattern({ type, target: contentScope }).test(entry.name),
    );
    if (candidates.length > 1000)
      throw error(
        400,
        "This folder has over 1,000 packages. Manage its files in File Manager.",
      );
    const rows = [];
    for (const entry of candidates.sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      ctx.signal.throwIfAborted();
      const relative = `${folder}/${entry.name}`;
      const target = await ctx.safePath(ctx.serverDir, relative);
      const before = await fs.lstat(target, EXACT);
      if (!before.isFile() || before.isSymbolicLink())
        throw error(
          409,
          `${entry.name} is not a regular ${type} file. Review it in File Manager.`,
        );
      const stamp = ctx.fileStamp(before);
      // The selected file is always hashed afresh; other files use their full
      // identity/timestamps to invalidate the reviewed dependency snapshot.
      const sha512 =
        relative === selectedPath ? await ctx.fileHash(target) : null;
      const row = {
        path: relative,
        title: entry.name,
        size: Number(before.size),
        sha512,
        stamp,
      };
      if (inspect && type === "mod" && !/\.disabled$/i.test(entry.name)) {
        try {
          const key = `${contentScope}:${loader}:${relative}:${stamp}`;
          let cached = metadata.get(key);
          if (!cached) {
            cached = await inspectInstalledMod(target, {
              loader,
              signal: ctx.signal,
              includeClient: contentScope === "automodpack",
            });
            metadata.set(key, cached);
            while (metadata.size > 1000)
              metadata.delete(metadata.keys().next().value);
          }
          Object.assign(row, cached);
        } catch (cause) {
          ctx.signal.throwIfAborted();
          row.issue = `${entry.name}: ${cause.message}`;
        }
      }
      if (
        ctx.fileStamp(before) !== ctx.fileStamp(await fs.lstat(target, EXACT))
      )
        throw error(
          409,
          "Installed content changed while its dependencies were being checked. Review removal again.",
        );
      rows.push(row);
    }
    return rows;
  };
  const snapshot = (rows) =>
    JSON.stringify(
      rows.map(({ path, sha512, stamp }) => [path, sha512, stamp]),
    );
  const prune = () => {
    for (const [id, plan] of plans)
      if (plan.expires <= Date.now()) plans.delete(id);
  };
  return {
    get busy() {
      return busy;
    },
    preview(input = {}) {
      return track(async () => {
        const type = input.type ?? "mod";
        const target = contentTarget({ ...input, type });
        if (
          !["mod", "plugin", "datapack", "resourcepack", "shader"].includes(
            type,
          )
        )
          throw error(400, "Choose installed content to remove.");
        const current = await available(type);
        const folder =
          autoModpackFolder({ type, target }) ??
          (type === "mod"
            ? "mods"
            : type === "plugin"
              ? "plugins"
              : `${current.world || "world"}/datapacks`);
        if (!isContentPath(input.path, folder, { type, target }))
          throw error(400, `Choose an installed ${type} to remove.`);
        const rows = await inventory(
          current.loader,
          true,
          type,
          folder,
          input.path,
          target,
        );
        const selected = rows.find((row) => row.path === input.path);
        if (!selected)
          throw error(
            404,
            `This installed ${type} no longer exists. Refresh installed ${type}s.`,
          );
        // A bundled library can also be supplied by a standalone mod or another
        // bundle (including the dependent's own JAR). Keep each version: an old
        // copy with the same ID must not hide the loss of a compatible library.
        const remaining = new Map(),
          requirements = new Map();
        for (const row of rows) {
          if (row === selected) continue;
          for (const { id, version } of row.providers ?? []) {
            if (!remaining.has(id)) remaining.set(id, new Set());
            remaining.get(id).add(version);
          }
          for (const { id, range } of row.requirements ?? []) {
            if (!requirements.has(id)) requirements.set(id, []);
            requirements.get(id).push(range);
          }
        }
        const provided = new Set(selected.provided ?? []);
        const stillProvided = (id) => {
          const ranges = requirements.get(id) ?? [];
          const removedVersions = (selected.providers ?? []).filter(
            (value) => value.id === id,
          );
          return [...(remaining.get(id) ?? [])].some((version) => {
            if (
              ["forge", "neoforge"].includes(current.loader) &&
              ranges.length &&
              ranges.every((range) =>
                installedModVersionSatisfies(version, range),
              )
            )
              return true;
            // For other loader syntax or versions we cannot order, retaining
            // the same known version preserves the existing requirement. All
            // selected copies must agree so a lower bundled version cannot
            // conceal the removal of a higher one.
            return (
              typeof version === "string" &&
              version.length > 0 &&
              !version.includes("${") &&
              removedVersions.length > 0 &&
              removedVersions.every((value) => value.version === version)
            );
          });
        };
        const dependents = rows
          .filter(
            (row) =>
              row !== selected &&
              row.required?.some(
                (id) => provided.has(id) && !stillProvided(id),
              ),
          )
          .map(({ path, title }) => ({ path, title }));
        const warnings = rows
          .filter((row) => row.issue)
          .map((row) => row.issue);
        const result = {
          title: selected.title || selected.path,
          files: [{ path: selected.path, size: selected.size }],
          dependents,
          warnings,
          blocked: dependents.length > 0,
          requiresAcknowledgement: warnings.length > 0,
        };
        if (result.blocked) return result;
        prune();
        if (plans.size >= 8) plans.delete(plans.keys().next().value);
        const planId = randomUUID(),
          expires = Date.now() + 15 * 60 * 1000;
        plans.set(planId, {
          type,
          target,
          folder,
          path: selected.path,
          loader: current.loader,
          snapshot: snapshot(rows),
          requiresAcknowledgement: result.requiresAcknowledgement,
          expires,
        });
        return {
          ...result,
          planId,
          expiresAt: new Date(expires).toISOString(),
        };
      });
    },
    remove(input = {}) {
      return track(async () => {
        if (input.confirmed !== true)
          throw error(400, "Review the removal and confirm it first.");
        const planType = plans.get(input.planId)?.type ?? "mod";
        const current = await available(planType);
        assertContentChangeStatus(current.status);
        if (ctx.isRecoveryRequired())
          throw error(
            409,
            "Resolve installation recovery before removing content.",
          );
        // Recheck after the async status read before claiming the operation.
        if (busy || ctx.isBusy())
          throw error(
            409,
            "Wait for the current Launchpad operation to finish.",
          );
        prune();
        const plan = plans.get(input.planId);
        if (!plan)
          throw error(
            409,
            "This removal review expired. Review the content again.",
          );
        if (
          plan.requiresAcknowledgement &&
          input.acknowledgedUnreadableDependencies !== true
        )
          throw error(
            400,
            "Acknowledge that unreadable mod metadata prevents a complete dependency check, or repair the listed files in File Manager first.",
          );
        busy = true;
        ctx.onBusyChange?.();
        try {
          return await ctx.withContentMutation(async () => {
            const current = await ctx.getServer();
            assertContentChangeStatus(current.status);
            if (current.loader !== plan.loader)
              throw error(
                409,
                "The server changed after this review. Review removal again.",
              );
            if (
              snapshot(
                await inventory(
                  plan.loader,
                  false,
                  plan.type,
                  plan.folder,
                  plan.path,
                  plan.target,
                ),
              ) !== plan.snapshot
            )
              throw error(
                409,
                "Installed content changed after this review. Review removal again.",
              );
            plans.delete(input.planId);
            metadata.clear();
            const recycled = await ctx.recycle(plan.path).catch((cause) => {
              throw contentFileChangeError(cause, current.status);
            });
            try {
              await ctx.onRemoved(plan.path, plan.type);
            } catch (cause) {
              try {
                await ctx.restore(recycled.id);
              } catch {
                throw error(
                  409,
                  "Removal could not finish. The original file is preserved in Recycle Bin and needs restoring.",
                );
              }
              throw error(
                500,
                "Removal could not be saved. The original file was restored.",
              );
            }
            return { ok: true, path: plan.path, recycled };
          });
        } finally {
          busy = false;
          ctx.onBusyChange?.();
        }
      });
    },
    cancel(id) {
      plans.delete(id);
      return { ok: true };
    },
    invalidate() {
      metadata.clear();
    },
    async close() {
      closing = true;
      await Promise.allSettled([...pending]);
      plans.clear();
      metadata.clear();
    },
  };
}

import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  ArrowRight,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  Check,
  ChevronDown,
  Download,
  FileCode2,
  Info,
  KeyRound,
  Layers3,
  LoaderCircle,
  Package,
  Power,
  PowerOff,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  formatBytes,
  messageOf,
  ServerScope,
  PanelScope,
  useServerApi,
  type PageProps,
} from "../api";
import { canChangeContent } from "../page-permissions";
import SearchField, { useDebouncedValue } from "../SearchField";
import RefreshButton, { refreshedTooltip } from "../RefreshButton";
import StatePanel from "../StatePanel";
import Pagination from "../Pagination";
import Switch from "../Switch";
import { DismissCountdown, notificationDurationMs } from "../DismissCountdown";
import {
  readPreference,
  writePreference,
  remoteLaunchpadViewKey,
} from "../preferences";
import {
  projectPageUrl,
  safeProjectUrl,
} from "../../shared/launchpad-project.mjs";
import {
  allCategoriesFor,
  matchesCategories,
  supportsCategory,
} from "../../shared/launchpad-categories.mjs";
import LaunchpadCategoryFilters from "./LaunchpadCategoryFilters";
import "./management.css";
import "./launchpad.css";

type ContentType =
  "modpack" | "mod" | "datapack" | "plugin" | "resourcepack" | "shader";
type LaunchpadTab = "modpack" | "mod" | "datapack" | "plugin" | "automodpack";
type Platform = {
  id: string;
  name: string;
  available: boolean;
  reason?: string;
  types: ContentType[];
  requiresKey?: boolean;
  keyConfigured?: boolean;
  sortOptions?: { id: string; label: string }[];
};
type Version = {
  id: string;
  name: string;
  version: string;
  gameVersions: string[];
  loaders: string[];
  publishedAt: string;
  downloadable: boolean;
};
type CatalogIdentity = {
  platform: string;
  projectId: string;
  versionId: string;
};
type Project = {
  id: string;
  platform: string;
  title: string;
  description: string;
  iconUrl?: string | null;
  downloads?: number;
  author?: string;
  authorLinks?: { name: string; url?: string }[];
  url?: string;
  addedAt?: string;
  releasedAt?: string;
  updatedAt?: string;
};
type InstalledItem = {
  path: string;
  sha512?: string;
  name: string;
  size: number;
  platform: string | null;
  projectId?: string;
  versionId?: string;
  catalogAliases?: CatalogIdentity[];
  versionName?: string;
  title?: string;
  iconUrl?: string;
  author?: string;
  authorLinks?: Project["authorLinks"];
  update?: Version | null;
  updateSource?: CatalogIdentity;
  url?: string;
  updateCheck?: "checked" | "unavailable" | "pending" | "unlisted";
  updateIssue?: string;
  active?: boolean;
  modifiedAt?: string;
  addedAt?: string;
  categories?: string[];
  mainCategory?: string;
  downloads?: number;
  follows?: number;
  featured?: boolean;
  updatedAt?: string;
  releasedAt?: string;
  gameVersions?: string[];
};
type Job = {
  id: string;
  planId?: string;
  status: "queued" | "running" | "completed" | "failed";
  message: string;
  completed: number;
  total: number;
  /** Byte-weighted progress across downloading and installing. */
  progress?: { completed: number; total: number };
  error?: string;
  retryable?: boolean;
  cancellable?: boolean;
  cancelled?: boolean;
  recoveryRequired?: boolean;
  retainedRecoveryPath?: string;
  retryInput?: {
    planId: string;
    confirmed: true;
    cleanInstall?: true;
    acknowledgedUnavailableDependencies?: true;
  };
  recoveryEntries?: unknown[];
};
type Config = {
  platforms: Platform[];
  targets?: string[];
  liveContentChanges?: boolean;
  /** The panel can review several installed files for removal together. */
  bulkRemoval?: boolean;
  gameVersion: string | null;
  loader: string | null;
  status: string;
  gameVersions?: string[];
  loaders?: string[];
  warnings: string[];
  job?: Job | null;
};
type SearchResult = {
  projects: Project[];
  total: number;
  offset: number;
  limit: number;
  warnings?: string[];
};
type InstalledResult = {
  items: InstalledItem[];
  warnings: string[];
  checkingUpdates?: boolean;
  progress?: { completed: number; total: number };
};
function installedProjectKeys(item: InstalledItem) {
  const keys = (item.catalogAliases ?? []).map(
    (alias) => `${alias.platform}:${alias.projectId}`,
  );
  if (item.platform && item.projectId)
    keys.push(`${item.platform}:${item.projectId}`);
  return keys;
}

function installedProjectHashes(items: InstalledItem[]) {
  const projects = new Map<string, Set<string>>();
  for (const item of items) {
    for (const key of installedProjectKeys(item)) {
      let hashes = projects.get(key);
      if (!hashes) {
        hashes = new Set();
        projects.set(key, hashes);
      }
      if (item.sha512) hashes.add(item.sha512);
    }
  }
  return projects;
}
function pendingInventory(result: InstalledResult): InstalledResult {
  return {
    ...result,
    warnings: [],
    checkingUpdates: false,
    progress: undefined,
    items: result.items.map((item) => ({
      ...item,
      update: null,
      updateSource: undefined,
      updateIssue: undefined,
      updateCheck: item.platform && item.projectId ? "pending" : undefined,
    })),
  };
}
function mergeLocalInventory(
  local: InstalledResult,
  previous?: InstalledResult,
): InstalledResult {
  const known = new Map(previous?.items.map((item) => [item.path, item]));
  return {
    ...local,
    items: local.items.map((item) => {
      const old = known.get(item.path);
      if (!old || !item.sha512 || item.sha512 !== old.sha512) return item;
      return {
        ...item,
        platform: old.platform || item.platform,
        projectId: old.projectId ?? item.projectId,
        versionId: old.versionId ?? item.versionId,
        catalogAliases: item.catalogAliases ?? old.catalogAliases,
        versionName: old.versionName ?? item.versionName,
        title: old.title ?? item.title,
        iconUrl: old.iconUrl ?? item.iconUrl,
        author: old.author ?? item.author,
        authorLinks: old.authorLinks ?? item.authorLinks,
        url: old.url ?? item.url,
        update: old.update !== undefined ? old.update : item.update,
        updateSource:
          old.update !== undefined || old.updateCheck
            ? old.updateSource
            : item.updateSource,
        updateCheck: old.updateCheck ?? item.updateCheck,
        updateIssue: old.updateIssue ?? item.updateIssue,
        categories: old.categories ?? item.categories,
        mainCategory: old.mainCategory ?? item.mainCategory,
        downloads: old.downloads ?? item.downloads,
        follows: old.follows ?? item.follows,
        featured: old.featured ?? item.featured,
        updatedAt: old.updatedAt ?? item.updatedAt,
        releasedAt: old.releasedAt ?? item.releasedAt,
        gameVersions: old.gameVersions ?? item.gameVersions,
      };
    }),
  };
}
type Plan = {
  planId: string;
  title: string;
  versionName: string;
  expiresAt: string;
  files: {
    path: string;
    size: number;
    action: "install" | "replace";
    previousPath?: string;
  }[];
  warnings: string[];
  cleanInstall?: boolean;
  hasExistingContent?: boolean;
  summary?: { fileCount: number; totalBytes: number };
  runtime?: {
    provider: string;
    version: string;
    build: string;
    software: string;
  };
  unavailableDependencies?: {
    platform: string;
    projectId?: string;
    versionId?: string | null;
    requiredBy: string;
    issue?: string;
  }[];
  bundledDependencies?: {
    title: string;
    version?: string;
    path: string;
    bundledWith: string;
    serverCompatible?: boolean;
  }[];
};
type Selection = {
  project: Project;
  installed?: InstalledItem;
  bulk?: boolean;
  /** The installed items a bulk review updates, in the order they were chosen. */
  updates?: InstalledItem[];
  /** A bulk review of checked rows rather than every available update. */
  chosen?: boolean;
};
/** Launchpad reviews at most this many updates in one installation. */
const maxBulkUpdates = 50;
/** The panel removes at most this many installed files in one review. */
const maxBulkRemovals = 100;
type RemovalPlan = {
  planId?: string;
  title: string;
  files: { path: string; size: number }[];
  dependents: { path: string; title: string }[];
  warnings: string[];
  blocked: boolean;
  requiresAcknowledgement?: boolean;
  expiresAt?: string;
};
const kinds = [
  { id: "modpack", label: "Modpacks", icon: Layers3 },
  { id: "mod", label: "Mods", icon: Puzzle },
  { id: "datapack", label: "Datapacks", icon: FileCode2 },
  { id: "plugin", label: "Plugins", icon: Package },
  { id: "automodpack", label: "AutoModpack", icon: Layers3 },
] as const;
const autoModpackKinds = [
  { id: "mod", label: "Mods" },
  { id: "resourcepack", label: "Resource Packs" },
  { id: "shader", label: "Shader Packs" },
] as const;
function firstAutoModpackType(platform?: Platform) {
  return autoModpackKinds.find(({ id }) => platform?.types.includes(id))?.id;
}
const rowsOptions = [5, 10, 25, 50, 75, 100];
const installedSortOptions = [
  { id: "name", label: "Name" },
  { id: "author", label: "Author" },
  { id: "featured", label: "Featured" },
  { id: "relevance", label: "Relevancy" },
  { id: "popular", label: "Popularity" },
  { id: "updated", label: "Latest Update" },
  { id: "newest", label: "Release Date" },
  { id: "downloads", label: "Total Downloads" },
  { id: "category", label: "Main Category" },
  { id: "gameVersion", label: "Game Version" },
] as const;
const installedColumnSorts = ["active", "added", "modified"] as const;
type InstalledSort =
  | (typeof installedSortOptions)[number]["id"]
  | (typeof installedColumnSorts)[number];
type SortDirection = "asc" | "desc";
const defaultInstalledDirection = (sort: InstalledSort): SortDirection =>
  ["name", "author", "category"].includes(sort) ? "asc" : "desc";

// Retain dismissals across page navigation, including a slow or offline remote
// panel. Scope them to the server/account rather than hiding another panel's job.
const dismissedJobs = new Map<string, Set<string>>();
function rememberDismissedJob(scope: string, id: string) {
  const ids = dismissedJobs.get(scope) ?? new Set<string>();
  ids.add(id);
  while (ids.size > 50) ids.delete(ids.values().next().value!);
  dismissedJobs.set(scope, ids);
  while (dismissedJobs.size > 100)
    dismissedJobs.delete(dismissedJobs.keys().next().value!);
}
// The sort in use before typing a search switched to Relevancy.
type SearchSortRestore =
  | { mode: "catalog"; sort: string }
  | { mode: "installed"; sort: InstalledSort; direction: SortDirection };
type SavedView = {
  platform?: string;
  type?: LaunchpadTab;
  gameVersion?: string;
  loader?: string;
  installedOnly?: boolean;
  sort?: string;
  installedSort?: InstalledSort;
  installedDirection?: SortDirection;
  categories?: string[];
};
function readSavedView(key: string): SavedView {
  try {
    const raw = readPreference(key, "session");
    if (!raw || raw.length > 4096) return {};
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    const values = saved as Record<string, unknown>;
    return {
      platform:
        typeof values.platform === "string" ? values.platform : undefined,
      type: kinds.some((kind) => kind.id === values.type)
        ? (values.type as LaunchpadTab)
        : undefined,
      gameVersion:
        typeof values.gameVersion === "string" &&
        (values.gameVersion === "" ||
          /^\d+(?:\.\d+)+$/.test(values.gameVersion))
          ? values.gameVersion
          : undefined,
      loader: typeof values.loader === "string" ? values.loader : undefined,
      installedOnly:
        typeof values.installedOnly === "boolean"
          ? values.installedOnly
          : undefined,
      sort: typeof values.sort === "string" ? values.sort : undefined,
      installedSort: [
        ...installedSortOptions.map((item) => item.id),
        ...installedColumnSorts,
      ].some((id) => id === values.installedSort)
        ? (values.installedSort as InstalledSort)
        : undefined,
      installedDirection:
        values.installedDirection === "asc" ||
        values.installedDirection === "desc"
          ? values.installedDirection
          : undefined,
      categories: Array.isArray(values.categories)
        ? values.categories
            .filter(
              (value): value is string =>
                typeof value === "string" &&
                ["mod", "resourcepack", "shader"].some((type) =>
                  allCategoriesFor(type).some((item) => item.id === value),
                ),
            )
            .slice(0, 10)
        : undefined,
    };
  } catch {
    return {};
  }
}
function compareInstalled(
  a: InstalledItem,
  b: InstalledItem,
  sort: InstalledSort,
  direction: SortDirection,
  query = "",
  type: ContentType = "mod",
) {
  const alphabetical = (left: string, right: string) =>
    left.localeCompare(right, undefined, {
      sensitivity: "base",
      numeric: true,
    });
  // Updates are a permanent first group. Direction only changes order inside
  // each group, across the entire inventory before pagination.
  const updates = Number(Boolean(b.update)) - Number(Boolean(a.update));
  if (updates) return updates;
  let order = 0;
  const sign = direction === "asc" ? 1 : -1;
  const date = (value?: string) =>
    Number.isFinite(Date.parse(value ?? "")) ? Date.parse(value!) : undefined;
  const text = (left = "", right = "") =>
    Number(!left) - Number(!right) || sign * alphabetical(left, right);
  const number = (left?: number, right?: number) => {
    const missingLeft = !Number.isFinite(left),
      missingRight = !Number.isFinite(right);
    return (
      Number(missingLeft) - Number(missingRight) ||
      (missingLeft ? 0 : sign * (left! - right!))
    );
  };
  if (sort === "name") {
    order = text(a.title?.trim() || a.name, b.title?.trim() || b.name);
  } else if (sort === "active") {
    order = number(Number(a.active !== false), Number(b.active !== false));
  } else if (sort === "featured") {
    order = number(Number(Boolean(a.featured)), Number(Boolean(b.featured)));
  } else if (sort === "relevance" && query) {
    const score = (item: InstalledItem) => {
      const title = (item.title || item.name).toLowerCase();
      return title === query
        ? 3
        : title.startsWith(query)
          ? 2
          : title.includes(query)
            ? 1
            : 0;
    };
    order = number(score(a), score(b));
  } else if (sort === "downloads" || sort === "popular") {
    const score = (item: InstalledItem) =>
      sort === "popular" ? (item.follows ?? item.downloads) : item.downloads;
    order = number(score(a), score(b));
  } else if (
    sort === "updated" ||
    sort === "newest" ||
    sort === "modified" ||
    sort === "added"
  ) {
    const key =
      sort === "updated"
        ? "updatedAt"
        : sort === "newest"
          ? "releasedAt"
          : sort === "added"
            ? "addedAt"
            : "modifiedAt";
    order = number(date(a[key]), date(b[key]));
  } else if (sort === "category") {
    const category = (item: InstalledItem) =>
      allCategoriesFor(type).find(
        (category) => category.id === item.mainCategory,
      )?.label ?? item.mainCategory;
    order = text(category(a), category(b));
  } else if (sort === "gameVersion") {
    const latest = (item: InstalledItem) =>
      [...(item.gameVersions ?? [])].sort(alphabetical).at(-1) ?? "";
    const left = latest(a),
      right = latest(b);
    order = text(left, right);
  } else if (sort === "author") {
    const left = a.author?.trim() ?? "";
    const right = b.author?.trim() ?? "";
    order = text(left, right);
  }
  return (
    order ||
    alphabetical(a.title?.trim() || a.name, b.title?.trim() || b.name) ||
    a.path.localeCompare(b.path)
  );
}
function updateCheckLabel(
  entry: InstalledItem,
  enabled: boolean,
  refreshing: boolean,
  updatePlatform?: string,
) {
  if (!enabled || !entry.platform || !entry.projectId) return null;
  if (entry.updateCheck === "unlisted")
    return updatePlatform
      ? `No release listed on ${updatePlatform}`
      : "No release listed";
  if (entry.updateCheck === "unavailable") return "Update check unavailable";
  if (entry.updateCheck === "pending")
    return refreshing ? null : "Update check unavailable";
  return null;
}
const modLoaders = ["fabric", "forge", "neoforge", "quilt"];
const pluginLoaders = [
  "paper",
  "purpur",
  "spigot",
  "bukkit",
  "folia",
  "velocity",
  "waterfall",
  "bungeecord",
];
const loadersFor = (type: ContentType) =>
  type === "resourcepack"
    ? []
    : type === "shader"
      ? ["iris", "optifine", "canvas", "vanilla"]
      : type === "datapack"
        ? ["datapack"]
        : type === "plugin"
          ? pluginLoaders
          : modLoaders;
const loaderNames: Record<string, string> = {
  fabric: "Fabric",
  forge: "Forge",
  neoforge: "NeoForge",
  quilt: "Quilt",
  paper: "Paper",
  purpur: "Purpur",
  spigot: "Spigot",
  bukkit: "Bukkit",
  folia: "Folia",
  velocity: "Velocity",
  waterfall: "Waterfall",
  bungeecord: "BungeeCord",
  sponge: "Sponge",
  datapack: "Datapack",
  iris: "Iris",
  optifine: "OptiFine",
  canvas: "Canvas",
  vanilla: "Vanilla",
};
const loaderName = (value: string) => loaderNames[value] ?? value;
const queryString = (values: Record<string, string | number | undefined>) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values))
    if (value !== undefined && value !== "") params.set(key, String(value));
  return params.toString();
};
function ProjectAuthors({ project }: { project: Project }) {
  if (project.authorLinks?.length)
    return (
      <span>
        By{" "}
        {project.authorLinks.map((author, index) => {
          const url = safeProjectUrl(author.url);
          return (
            <Fragment key={`${author.name}:${index}`}>
              {index > 0 && ", "}
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer">
                  {author.name}
                </a>
              ) : (
                author.name
              )}
            </Fragment>
          );
        })}
      </span>
    );
  return project.author ? (
    <span>By {project.author}</span>
  ) : (
    <span className="launchpad-unknown-author">Unknown</span>
  );
}
function InstalledDate({
  value,
  kind,
}: {
  value?: string;
  kind: "added" | "modified";
}) {
  const date = value ? new Date(value) : null;
  return (
    <div className={`launchpad-installed-date launchpad-date-${kind}`}>
      <span className="launchpad-sr-only">
        {kind === "added" ? "Date added: " : "Date modified: "}
      </span>
      {date && Number.isFinite(date.getTime()) ? (
        <time dateTime={value} title={date.toLocaleString()}>
          <span>
            {date.toLocaleDateString(undefined, {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}
          </span>
          <small>
            {date.toLocaleTimeString(undefined, {
              hour: "numeric",
              minute: "2-digit",
            })}
          </small>
        </time>
      ) : (
        <span>Unavailable</span>
      )}
    </div>
  );
}

export function ProjectIcon({ url }: { url?: string | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  const safe = url && /^https:\/\//i.test(url) ? url : null;
  return (
    <span className="launchpad-project-icon">
      {safe && failed !== safe ? (
        <img
          src={safe}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(safe)}
        />
      ) : (
        <Package size={29} aria-hidden="true" />
      )}
    </span>
  );
}

function SelectionActions({
  count,
  label,
  bottom,
  children,
}: {
  count: number;
  label: string;
  bottom: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = bottom ? "launchpad-bottom-selection" : "launchpad-selection";
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!group.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  function close() {
    if (!open) return;
    setOpen(false);
    trigger.current?.focus();
  }
  return (
    <div
      className="launchpad-selection-bar"
      ref={group}
      role="group"
      aria-label={`Selected ${label.toLowerCase()}`}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") close();
      }}
    >
      <strong className="launchpad-selection-summary">{count} selected</strong>
      <button
        type="button"
        className="btn primary launchpad-selection-toggle"
        ref={trigger}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {count} selected <ChevronDown size={15} />
      </button>
      <div id={id} className="launchpad-selection-actions" onClick={close}>
        {children}
      </div>
    </div>
  );
}

export default function Launchpad({
  notify,
  permissions,
}: PageProps & { permissions?: string[] }) {
  const allowChanges = canChangeContent(permissions);
  const { api, post } = useServerApi();
  const serverId = useContext(ServerScope);
  const panel = useContext(PanelScope);
  const viewKey =
    panel && panel.panelId !== "local"
      ? remoteLaunchpadViewKey(
          panel.panelId,
          panel.accountId ?? panel.sessionEpoch,
          serverId ?? "default",
        )
      : `mc-panel.launchpad.view.${serverId ?? "default"}`;
  const [viewReady, setViewReady] = useState<string | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [configError, setConfigError] = useState("");
  const [configLoading, setConfigLoading] = useState(true);
  const [platform, setPlatform] = useState("modrinth");
  const [type, setType] = useState<ContentType>("modpack");
  const [target, setTarget] = useState<"automodpack" | undefined>();
  const targetSupported = !target || Boolean(config?.targets?.includes(target));
  const activeTab: LaunchpadTab =
    target === "automodpack" ? "automodpack" : (type as LaunchpadTab);
  const contentKey = `${target ?? "server"}:${type}`;
  const hasActive = type === "mod" || target === "automodpack";
  const needsLoader = type !== "resourcepack" && type !== "shader";
  const contentLabel =
    (target ? autoModpackKinds : kinds).find((item) => item.id === type)
      ?.label ?? "content";
  const [gameVersion, setGameVersion] = useState("");
  const [loader, setLoader] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [statusStale, setStatusStale] = useState(false);
  // Opening a catalog match filters by its identity even when the installed
  // JAR was renamed or its other catalog uses a different display name.
  const [search, setQuery] = useState<
    | string
    | {
        title: string;
        projectKey: string;
        hashes: Set<string>;
      }
  >("");
  const query = typeof search === "string" ? search : search.title;
  const debouncedQuery = useDebouncedValue(query, 150);
  const filteredQuery = query ? debouncedQuery : "";
  const [sort, setSort] = useState("downloads");
  const [installedSort, setInstalledSort] = useState<InstalledSort>("name");
  const [installedDirection, setInstalledDirection] =
    useState<SortDirection>("asc");
  // Clearing the search restores this, unless another sort was picked meanwhile.
  const [searchSortRestore, setSearchSortRestore] =
    useState<SearchSortRestore | null>(null);
  const [installedOnly, setInstalledOnly] = useState(false);
  const [categories, setCategories] = useState<string[]>([]);
  const categoryKey = ["mod", "resourcepack", "shader"].includes(type)
    ? categories
        .filter((id) => installedOnly || supportsCategory(id, platform, type))
        .join(",")
    : "";
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(() => {
    try {
      const saved = Number(readPreference("mc-panel.launchpad.rows"));
      return rowsOptions.includes(saved) ? saved : 10;
    } catch {
      return 10;
    }
  });
  const [results, setResults] = useState<SearchResult | null>(null);
  const resultsElement = useRef<HTMLElement>(null);
  const resultsScope = useRef("");
  const [searchError, setSearchError] = useState("");
  const loaders = loadersFor(type).filter(
    (value) =>
      type === "shader" || !config?.loaders || config.loaders.includes(value),
  );
  const shaderCatalogLoaderUnavailable =
    type === "shader" && platform === "curseforge";
  const catalogLoader =
    type === "resourcepack" || shaderCatalogLoaderUnavailable ? "" : loader;
  // Installed updates and individual content installs target this server, even
  // when catalog filters are set to another Minecraft version or loader.
  const contentGameVersion =
    config?.gameVersion && /^\d+(?:\.\d+)+$/.test(config.gameVersion)
      ? config.gameVersion
      : gameVersion.trim();
  const contentLoader =
    type === "resourcepack"
      ? ""
      : config?.loader && loaders.includes(config.loader)
        ? config.loader
        : type === "datapack"
          ? "datapack"
          : loader;
  const inventoryScope = JSON.stringify([
    target,
    type,
    contentGameVersion,
    contentLoader,
  ]);
  const [inventory, setInventory] = useState<{
    api: typeof api;
    scope: string;
    type: ContentType;
    key: string;
    result: InstalledResult;
  } | null>(null);
  const inventoryRef = useRef<typeof inventory>(null);
  const inventoryCache = useRef(
    new Map<string, NonNullable<typeof inventory>>(),
  );
  const visibleInventory =
    inventory?.api === api && inventory.key === contentKey
      ? inventory
      : inventoryCache.current.get(contentKey);
  const installed =
    targetSupported && visibleInventory?.api === api
      ? visibleInventory.scope === inventoryScope
        ? visibleInventory.result
        : pendingInventory(visibleInventory.result)
      : null;
  const [scanLoading, setScanLoading] = useState(false);
  const [scanRefreshing, setScanRefreshing] = useState(false);
  const [scanError, setScanError] = useState("");
  const [reload, setReload] = useState(0);
  const otherModTarget =
    type === "mod" && !installedOnly && config?.targets?.includes("automodpack")
      ? target === "automodpack"
        ? "server"
        : "automodpack"
      : null;
  const otherModLabel = otherModTarget === "server" ? "Mods" : "AutoModpack";
  const OtherModIcon = otherModTarget === "server" ? Puzzle : Layers3;
  const [otherModIndex, setOtherModIndex] = useState<{
    api: typeof api;
    target: NonNullable<typeof otherModTarget>;
    projects: ReturnType<typeof installedProjectHashes>;
  } | null>(null);
  const catalogRefresh = useRef(false);
  const scanEpoch = useRef(0);
  const forceScan = useRef<{ api: typeof api; token: number } | null>(null);
  const refreshSequence = useRef(0);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
  const manualCompletion = useRef<((success: boolean) => void) | null>(null);
  const checkingForUpdates = manualRefreshing || scanRefreshing;
  const checkStatus = scanLoading
    ? "Reading installed files…"
    : installed?.checkingUpdates && installed.progress
      ? `Checking updates for ${Math.max(0, installed.progress.total - installed.progress.completed)} of ${installed.progress.total}…`
      : "Checking for updates…";
  const [pendingPaths, setPendingPaths] = useState<Set<string>>(new Set());
  const reloadContent = useCallback(() => {
    catalogRefresh.current = true;
    setReload((value) => value + 1);
  }, []);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [contentSelection, setContentSelection] = useState<{
    scope: string;
    paths: Set<string>;
  }>(() => ({ scope: "", paths: new Set() }));
  const [versions, setVersions] = useState<Version[]>([]);
  const [versionId, setVersionId] = useState("");
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState("");
  const [versionReload, setVersionReload] = useState(0);
  const [targetVersion, setTargetVersion] = useState("");
  const [targetLoader, setTargetLoader] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const consumedPlans = useRef(new Set<string>());
  const [cleanAccepted, setCleanAccepted] = useState(false);
  const [backupFirst, setBackupFirst] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [removal, setRemoval] = useState<{
    items: InstalledItem[];
    /** Reviewed from checked rows, so dependents can be added to the batch. */
    chosen?: boolean;
  } | null>(null);
  const [removalPlan, setRemovalPlan] = useState<RemovalPlan | null>(null);
  const [removalError, setRemovalError] = useState("");
  const [removalAcknowledged, setRemovalAcknowledged] = useState(false);
  const [busy, setBusy] = useState<
    | "preview"
    | "install"
    | "settings"
    | "removal-preview"
    | "remove"
    | "active"
    | null
  >(null);
  const [job, setJob] = useState<Job | null>(null);
  const [jobError, setJobError] = useState("");
  const [retryError, setRetryError] = useState<{
    jobId: string;
    message: string;
    unconfirmed: boolean;
  } | null>(null);
  const [jobReload, setJobReload] = useState(0);
  const [jobAction, setJobAction] = useState(false);
  const jobActionPending = useRef(false);
  const jobEpoch = useRef(0);
  const unavailableJobs = useRef(new Set<string>());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const session = useRef(0);
  const operation = useRef(0);
  const pending = useRef(false);
  const previewRequest = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const removalDialog = useRef<HTMLDialogElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const completedJob = useRef<{ scope: string; id: string } | null>(null);
  const source = config?.platforms.find((item) => item.id === platform);
  const autoModpackType = firstAutoModpackType(source);
  const canOpenTab = (tab: LaunchpadTab) =>
    installedOnly ||
    (tab === "automodpack"
      ? Boolean(autoModpackType)
      : Boolean(source?.types.includes(tab)));
  const inventoryReady = Boolean(config) && targetSupported;
  const sortOptions = source?.sortOptions ?? [];
  const catalogSort = sortOptions.some((item) => item.id === sort)
    ? sort
    : (sortOptions[0]?.id ?? "");
  const supported = targetSupported && Boolean(source?.types.includes(type));
  const working = Boolean(job && ["queued", "running"].includes(job.status));
  const failedRetry = job && retryError?.jobId === job.id ? retryError : null;
  const unconfirmedPlanId = failedRetry?.unconfirmed
    ? job?.retryInput?.planId
    : undefined;
  const timedJobId =
    job?.status === "completed" && !job.recoveryRequired ? job.id : null;
  const availableUpdates = (installed?.items ?? []).filter(
    (item) =>
      item.update &&
      item.platform &&
      item.projectId &&
      !pendingPaths.has(item.path),
  );
  const availableUpdatePaths = new Set(
    availableUpdates.map((item) => item.path),
  );
  // Checked rows belong to one server and content folder. Paths that are no
  // longer installed, or are being refreshed, simply drop out.
  const contentSelectionScope = `${serverId ?? "default"}:${type}:${target ?? ""}`;
  const chosenPaths =
    contentSelection.scope === contentSelectionScope
      ? contentSelection.paths
      : null;
  const selectedItems = chosenPaths
    ? (installed?.items ?? []).filter(
        (item) => chosenPaths.has(item.path) && !pendingPaths.has(item.path),
      )
    : [];
  const selectedPaths = new Set(selectedItems.map((item) => item.path));
  const selectedUpdates = selectedItems.filter((item) =>
    availableUpdatePaths.has(item.path),
  );
  function setChosen(change: (paths: Set<string>) => void) {
    setContentSelection((previous) => {
      const paths = new Set(
        previous.scope === contentSelectionScope ? previous.paths : [],
      );
      change(paths);
      return { scope: contentSelectionScope, paths };
    });
  }
  function clearChosen() {
    setContentSelection({ scope: "", paths: new Set() });
  }
  const canRecover = allowChanges && status === "offline" && !working;
  const liveContentChanges = config?.liveContentChanges === true;
  const reviewBlock = !allowChanges
    ? "Your account does not have permission to change server content."
    : working
      ? "Another installation is still running."
      : job?.recoveryRequired
        ? "Resolve the interrupted installation before changing server content."
        : unconfirmedPlanId
          ? "Wait while the panel checks whether the last installation started."
          : !targetSupported
            ? "This panel does not support this content target."
            : "";
  const fileChangeBlock =
    status === "offline" || (status === "running" && liveContentChanges)
      ? ""
      : !status
        ? "Server status is unavailable. Wait for the panel to reconnect."
        : status === "running"
          ? "Stop the server in Console before changing files."
          : "Wait for the server to finish starting or stopping before changing files.";
  const modpackInstallBlock =
    status === "running"
      ? "Stop the server in Console before confirming a modpack installation."
      : fileChangeBlock;
  const installBlock =
    reviewBlock || (type === "modpack" ? modpackInstallBlock : fileChangeBlock);
  const canInstall = !installBlock;
  const canReviewRemoval =
    !reviewBlock && (liveContentChanges || status === "offline");
  const canRetry =
    !reviewBlock &&
    !(job?.retryInput?.cleanInstall ? modpackInstallBlock : fileChangeBlock);
  const canDismissJob =
    permissions === undefined || permissions.includes("file.update");
  const contentName =
    type === "resourcepack"
      ? "resource pack"
      : type === "shader"
        ? "shader pack"
        : type === "plugin"
          ? "plugin"
          : type === "datapack"
            ? "datapack"
            : "mod";
  const minecraftVersions = [
    ...new Set(
      [
        ...(config?.gameVersions ?? []),
        config?.gameVersion,
        gameVersion,
        targetVersion,
      ].filter(
        (value): value is string =>
          typeof value === "string" && /^\d+(?:\.\d+)+$/.test(value),
      ),
    ),
  ];

  const loadConfig = useCallback(
    async (initial = false, fresh = false) => {
      const current = session.current;
      const currentOperation = operation.current;
      const epoch = jobEpoch.current;
      setConfigLoading(true);
      setConfigError("");
      try {
        const next = await api<Config>(
          `/launchpad${fresh ? "?refresh=1" : ""}`,
        );
        if (current !== session.current) return false;
        setConfig(next);
        setStatus(next.status);
        setStatusStale(false);
        // Refresh can discover an accepted installation whose POST response was
        // lost. Older reads must not replace a newer submission, poll or action.
        if (
          epoch === jobEpoch.current &&
          currentOperation === operation.current &&
          !jobActionPending.current &&
          !pending.current &&
          (!next.job || !unavailableJobs.current.has(next.job.id)) &&
          (next.job || initial)
        ) {
          jobEpoch.current++;
          setJob(
            next.job && !dismissedJobs.get(viewKey)?.has(next.job.id)
              ? next.job
              : null,
          );
          setJobError("");
          setRetryError((current) => {
            if (!current || current.jobId !== next.job?.id) return null;
            return current.unconfirmed
              ? { ...current, unconfirmed: false }
              : current;
          });
        }
        if (initial) {
          const saved = readSavedView(viewKey);
          const compatiblePlatform = (item: Platform) =>
            saved.type !== "automodpack" || Boolean(firstAutoModpackType(item));
          const first =
            next.platforms.find((item) => item.id === saved.platform) ??
            next.platforms.find(
              (item) =>
                item.id === "modrinth" &&
                item.available &&
                compatiblePlatform(item),
            ) ??
            next.platforms.find(
              (item) => item.available && compatiblePlatform(item),
            ) ??
            next.platforms.find(compatiblePlatform) ??
            next.platforms[0];
          setPlatform(first?.id ?? "modrinth");
          const savedAutoType = firstAutoModpackType(first);
          const restoreAutoModpack =
            saved.type === "automodpack" &&
            (saved.installedOnly || Boolean(savedAutoType));
          const initialType = restoreAutoModpack
            ? (savedAutoType ?? "mod")
            : saved.type &&
                saved.type !== "automodpack" &&
                (saved.installedOnly || first?.types.includes(saved.type))
              ? saved.type
              : pluginLoaders.includes(next.loader ?? "") &&
                  first?.types.includes("plugin")
                ? "plugin"
                : first?.types.includes("modpack")
                  ? "modpack"
                  : (first?.types[0] ?? "modpack");
          setType(initialType);
          setTarget(restoreAutoModpack ? "automodpack" : undefined);
          setGameVersion(
            saved.gameVersion !== undefined
              ? saved.gameVersion
              : next.gameVersion && /^\d+(?:\.\d+)+$/.test(next.gameVersion)
                ? next.gameVersion
                : "",
          );
          const validLoaders = loadersFor(initialType).filter(
            (value) => !next.loaders || next.loaders.includes(value),
          );
          setLoader(
            saved.loader === "" || validLoaders.includes(saved.loader ?? "")
              ? saved.loader!
              : validLoaders.includes(next.loader ?? "")
                ? next.loader!
                : initialType === "datapack"
                  ? "datapack"
                  : "",
          );
          setInstalledOnly(saved.installedOnly ?? false);
          setSort(
            first?.sortOptions?.some((item) => item.id === saved.sort)
              ? saved.sort!
              : (first?.sortOptions?.[0]?.id ?? "downloads"),
          );
          setInstalledSort(saved.installedSort ?? "name");
          setInstalledDirection(
            saved.installedDirection ??
              defaultInstalledDirection(saved.installedSort ?? "name"),
          );
          setCategories(
            saved.type === "automodpack" ? [] : (saved.categories ?? []),
          );
          setViewReady(viewKey);
        }
        return true;
      } catch (cause) {
        if (current === session.current) setConfigError(messageOf(cause));
        return false;
      } finally {
        if (current === session.current) setConfigLoading(false);
      }
    },
    [api, viewKey],
  );

  const refreshInstalled = useCallback(() => {
    if (scanRefreshing || manualCompletion.current)
      return Promise.resolve(false);
    catalogRefresh.current = true;
    const currentSession = session.current;
    setManualRefreshing(true);
    return new Promise<boolean>((resolve) => {
      manualCompletion.current = resolve;
      void loadConfig(false, true).then((configured) => {
        if (
          currentSession !== session.current ||
          manualCompletion.current !== resolve
        )
          return;
        if (!configured) {
          manualCompletion.current = null;
          setManualRefreshing(false);
          resolve(false);
          return;
        }
        forceScan.current = { api, token: ++refreshSequence.current };
        setReload((value) => value + 1);
      });
    });
  }, [api, loadConfig, scanRefreshing]);

  const reconcileJob = useCallback(async () => {
    const currentSession = session.current;
    await loadConfig();
    if (currentSession === session.current) reloadContent();
  }, [loadConfig, reloadContent]);

  const dismissCompletedJob = useCallback(
    (id: string) => {
      rememberDismissedJob(viewKey, id);
      if (canDismissJob) {
        void api(`/launchpad/jobs/${encodeURIComponent(id)}/dismiss`, {
          method: "POST",
          keepalive: true,
        }).catch(() => {});
      }
    },
    [api, canDismissJob, viewKey],
  );

  useEffect(() => {
    completedJob.current = timedJobId
      ? { scope: viewKey, id: timedJobId }
      : null;
    if (!timedJobId) return;
    const timer = window.setTimeout(() => {
      dismissCompletedJob(timedJobId);
      jobEpoch.current++;
      setJob((current) => (current?.id === timedJobId ? null : current));
    }, notificationDurationMs);
    return () => window.clearTimeout(timer);
  }, [timedJobId, viewKey, dismissCompletedJob]);

  useEffect(
    () => () => {
      const last = completedJob.current;
      if (last?.scope === viewKey) dismissCompletedJob(last.id);
    },
    [viewKey, dismissCompletedJob],
  );

  // Reviews reserve staged files. Release them on Back, close, server change,
  // or unmount; an accepted job owns its staging until it finishes.
  useEffect(() => {
    const id = plan?.planId;
    return () => {
      if (id && !consumedPlans.current.delete(id))
        void api(`/launchpad/preview/${encodeURIComponent(id)}/cancel`, {
          method: "POST",
          keepalive: true,
        }).catch(() => {});
    };
  }, [api, plan?.planId]);
  useEffect(() => {
    const id = removalPlan?.planId;
    return () => {
      if (id && !consumedPlans.current.delete(id))
        void api(
          `/launchpad/removal-preview/${encodeURIComponent(id)}/cancel`,
          {
            method: "POST",
            keepalive: true,
          },
        ).catch(() => {});
    };
  }, [api, removalPlan?.planId]);

  useEffect(() => {
    session.current++;
    jobActionPending.current = false;
    jobEpoch.current++;
    unavailableJobs.current.clear();
    setJobAction(false);
    setViewReady(null);
    setConfig(null);
    setResults(null);
    setInventory(null);
    inventoryRef.current = null;
    inventoryCache.current.clear();
    forceScan.current = null;
    manualCompletion.current?.(false);
    manualCompletion.current = null;
    setManualRefreshing(false);
    setPendingPaths(new Set());
    setStatusStale(false);
    setJob(null);
    setJobError("");
    setRetryError(null);
    setSelection(null);
    setPlan(null);
    setRemoval(null);
    setRemovalPlan(null);
    setRemovalError("");
    setSettingsOpen(false);
    setApiKey("");
    setQuery("");
    setSearchSortRestore(null);
    setSort("downloads");
    setInstalledSort("name");
    setInstalledDirection("asc");
    setOffset(0);
    setInstalledOnly(false);
    setCategories([]);
    setBusy(null);
    pending.current = false;
    void loadConfig(true);
    let statusFailures = 0;
    const timer = window.setInterval(() => {
      const current = session.current;
      void api<{ status: string }>("/server")
        .then((next) => {
          if (current === session.current) {
            statusFailures = 0;
            setStatus(next.status);
            setStatusStale(false);
          }
        })
        .catch(() => {
          if (current === session.current) {
            statusFailures++;
            setStatusStale(true);
            if (statusFailures > 1) setStatus(null);
          }
        });
    }, 5000);
    return () => {
      session.current++;
      operation.current++;
      previewRequest.current?.abort();
      manualCompletion.current?.(false);
      manualCompletion.current = null;
      window.clearInterval(timer);
    };
  }, [api, loadConfig]);

  useEffect(() => {
    if (!config || viewReady !== viewKey) return;
    try {
      writePreference(
        viewKey,
        JSON.stringify({
          platform,
          type: activeTab,
          gameVersion,
          loader,
          installedOnly,
          sort:
            searchSortRestore?.mode === "catalog" && sort === "relevance"
              ? searchSortRestore.sort
              : sort,
          ...(searchSortRestore?.mode === "installed" &&
          installedSort === "relevance"
            ? {
                installedSort: searchSortRestore.sort,
                installedDirection: searchSortRestore.direction,
              }
            : { installedSort, installedDirection }),
          categories,
        }),
        "session",
      );
    } catch {
      // Navigation still works when browser storage is unavailable.
    }
  }, [
    config,
    viewReady,
    viewKey,
    platform,
    type,
    activeTab,
    gameVersion,
    loader,
    installedOnly,
    sort,
    installedSort,
    installedDirection,
    searchSortRestore,
    categories,
  ]);

  // Keep the footer and scroll position steady while a new tab has no rows.
  useEffect(() => {
    const element = resultsElement.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (element.getAttribute("aria-busy") === "false") {
        element.style.setProperty(
          "--launchpad-results-height",
          `${entry.contentRect.height}px`,
        );
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [config]);

  useEffect(() => {
    if (!config || installedOnly || !source?.available || !supported) {
      setSearchError("");
      setResults(null);
      return;
    }
    // Only typing waits for a pause. Paging, filter changes and refreshes can
    // start immediately, without the former unconditional 300 ms timer.
    if (query.trim() !== filteredQuery.trim()) {
      setSearchError("");
      setResults(null);
      return;
    }
    const controller = new AbortController();
    const scope = JSON.stringify([
      platform,
      target,
      type,
      query.trim(),
      gameVersion.trim(),
      catalogLoader,
      catalogSort,
      categoryKey,
      offset,
      limit,
    ]);
    if (resultsScope.current !== scope) {
      resultsScope.current = scope;
      setResults(null);
    }
    setSearchError("");
    const refresh = catalogRefresh.current;
    catalogRefresh.current = false;
    void api<SearchResult>(
      `/launchpad/search?${queryString({ platform, type, target, query: query.trim(), gameVersion: gameVersion.trim(), loader: catalogLoader, sort: catalogSort, ...(categoryKey ? { categories: categoryKey } : {}), offset, limit, ...(refresh ? { refresh: "true" } : {}) })}`,
      { signal: controller.signal },
    )
      .then((next) => {
        if (controller.signal.aborted) return;
        if (next.offset !== offset) setOffset(next.offset);
        else if (offset > 0 && offset >= next.total)
          setOffset(Math.max(0, Math.ceil(next.total / limit) - 1) * limit);
        else setResults(next);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setSearchError(messageOf(cause));
      });
    return () => {
      controller.abort();
    };
  }, [
    api,
    config,
    source?.available,
    supported,
    installedOnly,
    platform,
    type,
    target,
    query,
    filteredQuery,
    catalogSort,
    categoryKey,
    gameVersion,
    catalogLoader,
    offset,
    limit,
    reload,
  ]);

  useEffect(() => {
    if (!otherModTarget) {
      setOtherModIndex(null);
      return;
    }
    const controller = new AbortController();
    const force = forceScan.current?.api === api;
    const read = async (local: boolean) => {
      const result = await api<InstalledResult>(
        `/launchpad/installed?${queryString({
          type: "mod",
          target: otherModTarget,
          gameVersion: contentGameVersion,
          loader: contentLoader,
          local: local ? "true" : undefined,
          quick: local ? "true" : undefined,
          identityOnly: "true",
          refresh: !local && force ? "true" : undefined,
        })}`,
        {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(local ? 30_000 : 120_000),
          ]),
        },
      );
      if (!controller.signal.aborted)
        setOtherModIndex({
          api,
          target: otherModTarget,
          projects: installedProjectHashes(result.items),
        });
      return result;
    };
    void (async () => {
      const local = await read(true).catch(() => null);
      if (controller.signal.aborted || local?.items.length === 0) return;
      // Keep confirmed local matches available if the provider is offline.
      await read(false).catch(() => {
        if (!local && !controller.signal.aborted) setOtherModIndex(null);
      });
    })();
    return () => controller.abort();
  }, [api, otherModTarget, contentGameVersion, contentLoader, reload]);

  useEffect(() => {
    if (!inventoryReady) {
      setScanLoading(false);
      setScanRefreshing(false);
      setManualRefreshing(false);
      forceScan.current = null;
      manualCompletion.current?.(true);
      manualCompletion.current = null;
      return;
    }
    const epoch = ++scanEpoch.current;
    const currentSession = session.current;
    const controller = new AbortController();
    const current = () =>
      !controller.signal.aborted &&
      epoch === scanEpoch.current &&
      currentSession === session.current;
    const cached = inventoryCache.current.get(contentKey);
    inventoryRef.current = cached?.api === api ? cached : null;
    let hasSnapshot =
      inventoryRef.current?.api === api &&
      inventoryRef.current.key === contentKey;
    setScanLoading(!hasSnapshot);
    setScanRefreshing(true);
    setScanError("");
    if (!hasSnapshot) {
      inventoryRef.current = null;
      setInventory(null);
    } else if (inventoryRef.current!.scope !== inventoryScope) {
      const next = {
        api,
        scope: inventoryScope,
        type,
        key: contentKey,
        result: pendingInventory(inventoryRef.current!.result),
      };
      inventoryRef.current = next;
      inventoryCache.current.set(contentKey, next);
      setInventory(next);
    }
    const publish = (result: InstalledResult, local = false) => {
      if (!current()) return;
      const next = {
        api,
        scope: inventoryScope,
        type,
        key: contentKey,
        result: local
          ? mergeLocalInventory(result, inventoryRef.current?.result)
          : result,
      };
      inventoryRef.current = next;
      inventoryCache.current.set(contentKey, next);
      setInventory(next);
      hasSnapshot = true;
      if (local) setPendingPaths(new Set());
    };
    async function readStage(
      local: boolean,
      force: boolean,
      remaining = 45_000,
    ) {
      const stage = new AbortController();
      let timer: number;
      let abort: () => void = () => {};
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => {
          stage.abort();
          reject(new DOMException("Installed refresh cancelled", "AbortError"));
        };
        controller.signal.addEventListener("abort", abort, { once: true });
        timer = window.setTimeout(
          () => {
            stage.abort();
            reject(
              new Error(
                local
                  ? "Reading installed files took too long. Please try again."
                  : "The online check took too long. Please try again shortly.",
              ),
            );
          },
          local ? 30_000 : Math.max(1, Math.min(45_000, remaining)),
        );
      });
      try {
        return await Promise.race([
          api<InstalledResult>(
            `/launchpad/installed?${queryString({
              type,
              target,
              gameVersion: contentGameVersion,
              loader: contentLoader,
              local: local ? "true" : undefined,
              quick: local ? "true" : undefined,
              refresh: !local && force ? "true" : undefined,
              background: !local ? "true" : undefined,
            })}`,
            { signal: stage.signal },
          ),
          cancelled,
        ]);
      } finally {
        window.clearTimeout(timer!);
        controller.signal.removeEventListener("abort", abort);
      }
    }
    const timer = window.setTimeout(() => {
      const forcedRequest =
        forceScan.current?.api === api ? forceScan.current : null;
      const force = Boolean(forcedRequest);
      void (async () => {
        let success = false;
        try {
          publish(await readStage(true, false), true);
        } catch (cause) {
          if (!current()) return;
          setScanError(
            `Unable to read local installed files. ${messageOf(cause)}`,
          );
        } finally {
          if (current()) setScanLoading(false);
        }
        if (!current()) return;
        let receivedOnline = false;
        try {
          const deadline = Date.now() + 120_000;
          let result = await readStage(false, force);
          publish(result);
          receivedOnline = true;
          while (current() && result.checkingUpdates) {
            await new Promise<void>((resolve) => {
              const done = () => {
                window.clearTimeout(wait);
                controller.signal.removeEventListener("abort", done);
                resolve();
              };
              const wait = window.setTimeout(done, 3000);
              controller.signal.addEventListener("abort", done, { once: true });
            });
            if (!current()) return;
            if (Date.now() >= deadline)
              throw new Error(
                "The update check is taking longer than expected. Try again to see its latest results.",
              );
            result = await readStage(false, false, deadline - Date.now());
            publish(result);
          }
          if (current()) {
            setScanError("");
            setPendingPaths(new Set());
            success = true;
          }
        } catch (cause) {
          if (current()) {
            const snapshot = inventoryRef.current;
            if (
              contentGameVersion &&
              (!needsLoader || contentLoader) &&
              snapshot?.api === api &&
              snapshot.scope === inventoryScope
            ) {
              publish({
                ...snapshot.result,
                items: snapshot.result.items.map((item) =>
                  item.platform &&
                  item.projectId &&
                  (!receivedOnline ||
                    !item.updateCheck ||
                    item.updateCheck === "pending")
                    ? {
                        ...item,
                        updateCheck: "unavailable",
                        updateIssue: messageOf(cause),
                      }
                    : item,
                ),
              });
            }
            setScanError(
              `${
                hasSnapshot
                  ? "Installed files are available, but online details could not be refreshed."
                  : "Unable to refresh installed content."
              } ${messageOf(cause)}`,
            );
          }
        } finally {
          if (current()) {
            setScanLoading(false);
            setScanRefreshing(false);
            if (success) setLastRefreshedAt(Date.now());
            if (
              forcedRequest &&
              forceScan.current?.token === forcedRequest.token
            ) {
              forceScan.current = null;
              setManualRefreshing(false);
              manualCompletion.current?.(success);
              manualCompletion.current = null;
            }
          }
        }
      })();
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      scanEpoch.current++;
    };
  }, [
    api,
    inventoryReady,
    inventoryScope,
    type,
    target,
    contentKey,
    needsLoader,
    contentGameVersion,
    contentLoader,
    reload,
  ]);

  useEffect(() => {
    if (selection) dialog.current?.showModal();
    else dialog.current?.close();
  }, [selection]);
  useEffect(() => {
    if (settingsOpen) settingsDialog.current?.showModal();
    else settingsDialog.current?.close();
  }, [settingsOpen]);
  useEffect(() => {
    if (removal) removalDialog.current?.showModal();
    else removalDialog.current?.close();
  }, [removal]);
  useEffect(() => {
    if (!targetSupported || !selection || selection.bulk) return;
    const controller = new AbortController();
    setVersionsLoading(true);
    setVersionsError("");
    setVersions([]);
    setVersionId("");
    const timer = window.setTimeout(() => {
      void api<{ versions: Version[] }>(
        `/launchpad/versions?${queryString({ platform: selection.project.platform, projectId: selection.project.id, type, target, gameVersion: targetVersion.trim(), loader: targetLoader })}`,
        { signal: controller.signal },
      )
        .then((next) => {
          if (controller.signal.aborted) return;
          setVersions(next.versions);
          const preferred =
            next.versions.find(
              (version) =>
                version.downloadable &&
                version.id === selection.installed?.update?.id,
            ) ?? next.versions.find((version) => version.downloadable);
          setVersionId(preferred?.id ?? "");
        })
        .catch((cause) => {
          if (!controller.signal.aborted) setVersionsError(messageOf(cause));
        })
        .finally(() => {
          if (!controller.signal.aborted) setVersionsLoading(false);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    api,
    selection,
    type,
    target,
    targetSupported,
    targetVersion,
    targetLoader,
    versionReload,
  ]);

  const findAcceptedJob = useCallback(
    async (planId: string, previousJobId?: string, signal?: AbortSignal) => {
      const { job } = await api<Config>("/launchpad", { signal });
      return job?.planId === planId && job.id !== previousJobId ? job : null;
    },
    [api],
  );

  useEffect(() => {
    if (!job || (!working && !unconfirmedPlanId)) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      if (jobActionPending.current) {
        timer = window.setTimeout(poll, 1000);
        return;
      }
      const epoch = jobEpoch.current;
      try {
        // A retry with a lost response has no new job ID yet. Look up the
        // reviewed plan until the host responds, without resubmitting it.
        const next = unconfirmedPlanId
          ? await findAcceptedJob(unconfirmedPlanId, job.id, controller.signal)
          : (
              await api<{ job: Job }>(
                `/launchpad/jobs/${encodeURIComponent(job.id)}`,
                { signal: controller.signal },
              )
            ).job;
        if (controller.signal.aborted) return;
        if (epoch !== jobEpoch.current) {
          timer = window.setTimeout(poll, 1000);
          return;
        }
        jobEpoch.current++;
        if (!next) {
          setRetryError((current) =>
            current?.jobId === job.id
              ? { ...current, unconfirmed: false }
              : current,
          );
          return;
        }
        setJob(next);
        setRetryError(null);
        setJobError("");
        if (["completed", "failed"].includes(next.status)) void reconcileJob();
        else if (["queued", "running"].includes(next.status))
          timer = window.setTimeout(poll, 1000);
      } catch (cause) {
        if (!controller.signal.aborted) {
          if (epoch !== jobEpoch.current) {
            timer = window.setTimeout(poll, 1000);
            return;
          }
          if (
            !unconfirmedPlanId &&
            (cause as { status?: number }).status === 404
          ) {
            unavailableJobs.current.add(job.id);
            jobEpoch.current++;
            setJob(null);
            setJobError(
              "This installation is no longer being tracked. Check the installed list for its result.",
            );
            void reconcileJob();
            return;
          }
          if (!unconfirmedPlanId) setJobError(messageOf(cause));
          timer = window.setTimeout(poll, 3000);
        }
      }
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    api,
    job?.id,
    job?.status,
    working,
    unconfirmedPlanId,
    jobReload,
    reconcileJob,
    findAcceptedJob,
  ]);

  async function actOnJob(action: "cancel" | "recover") {
    if (
      !job ||
      !allowChanges ||
      (action === "recover" && !canRecover) ||
      jobActionPending.current
    )
      return;
    const currentSession = session.current;
    const id = job.id;
    jobActionPending.current = true;
    jobEpoch.current++;
    setJobAction(true);
    try {
      const result = await post<{ job?: Job }>(
        action === "cancel"
          ? `/launchpad/jobs/${encodeURIComponent(id)}/cancel`
          : "/launchpad/recovery/resolve",
      );
      if (session.current === currentSession && result.job)
        setJob((current) =>
          current?.id === id && result.job?.id === id ? result.job : current,
        );
    } catch (cause) {
      if (session.current === currentSession) notify(messageOf(cause), true);
    } finally {
      if (session.current === currentSession) {
        jobActionPending.current = false;
        jobEpoch.current++;
        setJobAction(false);
        setJobReload((value) => value + 1);
      }
    }
  }

  function chooseProject(project: Project, entry?: InstalledItem) {
    if (!allowChanges || !targetSupported) return;
    operation.current++;
    previewRequest.current?.abort();
    setDialogError("");
    setPlan(null);
    setCleanAccepted(false);
    setBackupFirst(false);
    // Modpacks replace the server runtime, so catalog installs start with the
    // chosen filters. Installed-only updates keep the current server target.
    const browsingModpack = type === "modpack" && !installedOnly;
    setTargetVersion(
      browsingModpack
        ? gameVersion.trim() || contentGameVersion
        : contentGameVersion,
    );
    setTargetLoader(browsingModpack ? loader || contentLoader : contentLoader);
    const source = entry?.updateSource;
    setSelection({
      project: source
        ? {
            ...project,
            id: source.projectId,
            platform: source.platform,
            url: projectPageUrl(source),
          }
        : project,
      installed: entry && source ? { ...entry, ...source } : entry,
    });
  }
  function closeSelection() {
    if (busy === "install") return;
    operation.current++;
    previewRequest.current?.abort();
    setSelection(null);
    setPlan(null);
    setCleanAccepted(false);
    setDialogError("");
    pending.current = false;
    setBusy(null);
  }
  function closeRemoval() {
    if (busy === "remove") return;
    operation.current++;
    setRemoval(null);
    setRemovalPlan(null);
    setRemovalError("");
    pending.current = false;
    setBusy(null);
  }
  async function reviewRemoval(items: InstalledItem[], chosen = false) {
    if (pending.current || !canReviewRemoval || !items.length) return;
    if (items.length > maxBulkRemovals) return;
    if (items.length > 1 && config?.bulkRemoval !== true) return;
    const currentSession = session.current,
      currentOperation = ++operation.current;
    setRemoval({ items, chosen });
    setRemovalPlan(null);
    setRemovalError("");
    pending.current = true;
    setRemovalAcknowledged(false);
    setBusy("removal-preview");
    try {
      const next = await post<RemovalPlan>("/launchpad/removal-preview", {
        // Older panels only accept `path`, so a single file keeps using it.
        ...(items.length === 1
          ? { path: items[0].path }
          : { paths: items.map((item) => item.path) }),
        type,
        target,
      });
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        setRemovalPlan(next);
      } else if (next.planId) {
        void post(
          `/launchpad/removal-preview/${encodeURIComponent(next.planId)}/cancel`,
        ).catch(() => {});
      }
    } catch (cause) {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      )
        setRemovalError(messageOf(cause));
    } finally {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  async function removeMod() {
    if (
      pending.current ||
      !removal ||
      !removalPlan?.planId ||
      removalPlan.blocked ||
      (removalPlan.requiresAcknowledgement && !removalAcknowledged) ||
      !canInstall
    )
      return;
    const currentSession = session.current,
      currentOperation = operation.current;
    pending.current = true;
    setBusy("remove");
    setRemovalError("");
    try {
      await post("/launchpad/remove", {
        planId: removalPlan.planId,
        ...(target ? { target, type } : {}),
        confirmed: true,
        ...(removalAcknowledged
          ? { acknowledgedUnreadableDependencies: true }
          : {}),
      });
      consumedPlans.current.add(removalPlan.planId);
      if (
        currentSession !== session.current ||
        currentOperation !== operation.current
      )
        return;
      setRemoval(null);
      setRemovalPlan(null);
      const removedPaths = new Set(removalPlan.files.map((file) => file.path));
      if (inventoryRef.current?.api === api) {
        const next = {
          ...inventoryRef.current,
          result: {
            ...inventoryRef.current.result,
            items: inventoryRef.current.result.items.filter(
              (item) => !removedPaths.has(item.path),
            ),
          },
        };
        inventoryRef.current = next;
        inventoryCache.current.set(next.key, next);
        setInventory(next);
      }
      if (removal.chosen || removal.items.length > 1)
        setContentSelection((selected) => {
          const paths = new Set(selected.paths);
          for (const path of removedPaths) paths.delete(path);
          return { ...selected, paths };
        });
      reloadContent();
      notify(
        removal.items.length === 1
          ? `${removal.items[0].title || removal.items[0].name} moved to Recycle Bin.`
          : `${pluralName(removal.items.length)} moved to Recycle Bin.`,
      );
    } catch (cause) {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        setRemovalError(messageOf(cause));
        // A failed or stale confirmation needs a fresh dependency/file review.
        setRemovalPlan(null);
      }
    } finally {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  function prepareReview(route: string, body: unknown) {
    previewRequest.current?.abort();
    const controller = new AbortController();
    previewRequest.current = controller;
    return api<Plan>(route, {
      method: "POST",
      body: JSON.stringify(body),
      signal: controller.signal,
    }).finally(() => {
      if (previewRequest.current === controller) previewRequest.current = null;
    });
  }
  async function preview(event: FormEvent) {
    event.preventDefault();
    if (selection?.bulk) {
      await reviewUpdates(selection.updates ?? [], selection.chosen);
      return;
    }
    if (plan || !selection || !versionId || pending.current) return;
    if (!targetVersion.trim()) {
      setDialogError(
        "Choose your server’s Minecraft version before reviewing this installation.",
      );
      return;
    }
    if (needsLoader && !targetLoader) {
      setDialogError(
        "Choose your server’s loader before reviewing this installation.",
      );
      return;
    }
    if (reviewBlock) return;
    const currentSession = session.current,
      currentOperation = operation.current;
    setCleanAccepted(false);
    pending.current = true;
    setBusy("preview");
    setDialogError("");
    try {
      const next = await prepareReview("/launchpad/preview", {
        platform: selection.project.platform,
        projectId: selection.project.id,
        versionId,
        type,
        target,
        gameVersion: targetVersion.trim(),
        loader: targetLoader,
        ...(selection.installed
          ? { replacePath: selection.installed.path }
          : {}),
      });
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        setPlan(next);
      } else if (next.planId) {
        void post(
          `/launchpad/preview/${encodeURIComponent(next.planId)}/cancel`,
        ).catch(() => {});
      }
    } catch (cause) {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      )
        setDialogError(messageOf(cause));
    } finally {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  async function install() {
    if (!plan || pending.current) return;
    if ((type === "modpack" || plan.cleanInstall) && !cleanAccepted) return;
    if (!canInstall) {
      setDialogError(installBlock);
      return;
    }
    const currentSession = session.current,
      currentOperation = operation.current;
    jobEpoch.current++;
    const accept = (next: Job) => {
      consumedPlans.current.add(plan.planId);
      jobEpoch.current++;
      setJob(next);
      setPendingPaths(
        new Set(
          plan.cleanInstall || type === "modpack"
            ? inventoryRef.current?.result.items.map((item) => item.path)
            : plan.files.flatMap((file) => [
                file.path,
                ...(file.previousPath ? [file.previousPath] : []),
              ]),
        ),
      );
      setJobError("");
      if (selection?.bulk) clearChosen();
      setSelection(null);
      setPlan(null);
      if (["completed", "failed"].includes(next.status)) void reconcileJob();
    };
    pending.current = true;
    setBusy("install");
    setDialogError("");
    try {
      if (backupFirst && (type === "modpack" || plan.cleanInstall)) {
        await post("/backups", { name: "Before modpack installation" });
        if (
          currentSession !== session.current ||
          currentOperation !== operation.current
        )
          return;
      }
      const next = await post<{ job: Job }>("/launchpad/install", {
        planId: plan.planId,
        ...(target ? { target, type } : {}),
        confirmed: true,
        ...(type === "modpack" || plan.cleanInstall
          ? { cleanInstall: true }
          : {}),
        ...(plan.unavailableDependencies?.length
          ? { acknowledgedUnavailableDependencies: true }
          : {}),
      });
      if (
        currentSession !== session.current ||
        currentOperation !== operation.current
      )
        return;
      accept(next.job);
    } catch (cause) {
      // The host owns accepted work even when the transport loses its response.
      // Correlate by review, never by whichever unrelated job is retained last.
      if (
        currentSession !== session.current ||
        currentOperation !== operation.current
      )
        return;
      const accepted = await findAcceptedJob(plan.planId, job?.id).catch(
        () => null,
      );
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        if (accepted) accept(accepted);
        else setDialogError(messageOf(cause));
      }
    } finally {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  function reviewAllUpdates() {
    return reviewUpdates(availableUpdates.slice(0, maxBulkUpdates));
  }
  async function reviewUpdates(updates: InstalledItem[], chosen = false) {
    if (pending.current || reviewBlock || type === "modpack") return;
    if (!updates.length || updates.length > maxBulkUpdates) return;
    const currentSession = session.current,
      currentOperation = ++operation.current;
    setSelection({
      project: {
        id: "updates",
        platform: "",
        title: `Update ${updates.length} ${chosen ? "selected" : "installed"} ${updates.length === 1 ? "item" : "items"}`,
        description: "",
      },
      bulk: true,
      updates,
      chosen,
    });
    setTargetVersion(contentGameVersion);
    setTargetLoader(contentLoader);
    setPlan(null);
    setDialogError("");
    setBusy("preview");
    pending.current = true;
    try {
      const next = await prepareReview("/launchpad/updates/preview", {
        type,
        target,
        gameVersion: contentGameVersion,
        loader: contentLoader,
        updates: updates.map((item) => ({
          platform: item.updateSource?.platform ?? item.platform,
          projectId: item.updateSource?.projectId ?? item.projectId,
          versionId: item.update!.id,
          replacePath: item.path,
        })),
      });
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      )
        setPlan(next);
      else
        void post(
          `/launchpad/preview/${encodeURIComponent(next.planId)}/cancel`,
        ).catch(() => {});
    } catch (cause) {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      )
        setDialogError(messageOf(cause));
    } finally {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  async function retryDownload() {
    if (pending.current || !canRetry || !job?.retryable || !job.retryInput)
      return;
    const currentSession = session.current,
      currentOperation = ++operation.current;
    jobEpoch.current++;
    pending.current = true;
    setBusy("install");
    setJobError("");
    try {
      const { job: next } = await post<{ job: Job }>(
        "/launchpad/install",
        job.retryInput,
      );
      if (
        currentSession !== session.current ||
        currentOperation !== operation.current
      )
        return;
      jobEpoch.current++;
      setRetryError(null);
      setJob(next);
      if (["completed", "failed"].includes(next.status)) void reconcileJob();
    } catch (cause) {
      if (
        currentSession !== session.current ||
        currentOperation !== operation.current
      )
        return;
      const status = (cause as { status?: number }).status;
      // A conflict can mean another client already started this retry.
      setRetryError({
        jobId: job.id,
        message: messageOf(cause),
        unconfirmed:
          !status || status === 408 || status === 409 || status >= 500,
      });
    } finally {
      if (
        currentSession === session.current &&
        currentOperation === operation.current
      ) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  async function saveKey(value: string) {
    if (permissions !== undefined || pending.current) return;
    const currentSession = session.current;
    pending.current = true;
    setBusy("settings");
    setSettingsError("");
    try {
      const next = await api<Config>("/launchpad/settings", {
        method: "PUT",
        body: JSON.stringify({ curseforgeApiKey: value.trim() }),
      });
      if (currentSession !== session.current) return;
      setConfig(next);
      setApiKey("");
      setSettingsOpen(false);
      reloadContent();
      notify(
        value.trim()
          ? "CurseForge API key saved."
          : "Saved CurseForge API key removed.",
      );
    } catch (cause) {
      if (currentSession === session.current)
        setSettingsError(messageOf(cause));
    } finally {
      if (currentSession === session.current) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  /** Renames one installed file to enable or disable it, then shows the result. */
  async function changeActive(
    entry: InstalledItem,
    active: boolean,
    currentSession: number,
  ) {
    const result = await post<{
      path: string;
      active: boolean;
      modifiedAt: string;
      addedAt: string;
    }>("/launchpad/active", {
      path: entry.path,
      active,
      ...(target ? { type, target } : {}),
    });
    if (currentSession !== session.current) return false;
    const previous = inventoryCache.current.get(contentKey);
    if (previous?.api === api) {
      const next = {
        ...previous,
        result: {
          ...previous.result,
          items: previous.result.items.map((item) =>
            item.path === entry.path
              ? {
                  ...item,
                  ...result,
                  name: result.path.split("/").at(-1) || item.name,
                }
              : item,
          ),
        },
      };
      inventoryCache.current.set(contentKey, next);
      if (inventoryRef.current?.key === contentKey) {
        scanEpoch.current++;
        inventoryRef.current = next;
        setInventory(next);
      }
    }
    // The file was renamed, so a checked row keeps its check under its new path.
    if (result.path !== entry.path)
      setContentSelection((selected) => {
        if (!selected.paths.has(entry.path)) return selected;
        const paths = new Set(selected.paths);
        paths.delete(entry.path);
        paths.add(result.path);
        return { ...selected, paths };
      });
    return true;
  }
  async function setModActive(entry: InstalledItem, active: boolean) {
    if (pending.current || !canInstall || !hasActive) return;
    const currentSession = session.current;
    pending.current = true;
    setBusy("active");
    try {
      if (!(await changeActive(entry, active, currentSession))) return;
      reloadContent();
      notify(
        `${entry.title || entry.name} ${active ? "enabled" : "disabled"}.`,
      );
    } catch (cause) {
      if (currentSession === session.current) notify(messageOf(cause), true);
    } finally {
      if (currentSession === session.current) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  /** Enables or disables every checked file, one at a time, and keeps them checked. */
  async function setSelectedActive(entries: InstalledItem[], active: boolean) {
    if (pending.current || !canInstall || !hasActive) return;
    const changing = entries.filter(
      (entry) => (entry.active !== false) !== active,
    );
    if (!changing.length) return;
    const currentSession = session.current;
    pending.current = true;
    setBusy("active");
    let changed = 0;
    const failures: string[] = [];
    try {
      for (const entry of changing) {
        try {
          if (!(await changeActive(entry, active, currentSession))) return;
          changed++;
        } catch (cause) {
          if (currentSession !== session.current) return;
          failures.push(`${entry.title || entry.name}: ${messageOf(cause)}`);
        }
      }
      reloadContent();
      const verb = active ? "enabled" : "disabled";
      notify(
        failures.length
          ? `${changed ? `${pluralName(changed)} ${verb}. ` : ""}${failures.length === 1 ? `${failures[0]}` : `${failures.length} could not be ${verb}. ${failures[0]}`}`
          : `${pluralName(changed)} ${verb}.`,
        failures.length > 0,
      );
    } finally {
      if (currentSession === session.current) {
        pending.current = false;
        setBusy(null);
      }
    }
  }
  function changeType(next: ContentType, nextTarget: typeof target) {
    if (busy || selection || removal) return;
    setTarget(nextTarget);
    setType(next);
    setCategories([]);
    setLoader((current) =>
      loadersFor(next).includes(current)
        ? current
        : next === "datapack"
          ? "datapack"
          : loadersFor(next).includes(config?.loader ?? "")
            ? config!.loader!
            : "",
    );
    restoreSearchSort();
    setQuery("");
    setOffset(0);
    if (next !== type || nextTarget !== target) {
      setResults(null);
      setSearchError("");
      setScanError("");
    }
  }
  // Typing a search shows the best matches first; clearing it restores the
  // previous sort unless another one was picked during the search.
  function changeSearch(value: string) {
    const searching = Boolean(value.trim());
    if (searching && !query.trim()) {
      if (installedOnly) {
        if (installedSort !== "relevance") {
          setSearchSortRestore({
            mode: "installed",
            sort: installedSort,
            direction: installedDirection,
          });
          setInstalledSort("relevance");
          setInstalledDirection("desc");
        }
      } else if (
        catalogSort !== "relevance" &&
        sortOptions.some((item) => item.id === "relevance")
      ) {
        setSearchSortRestore({ mode: "catalog", sort: catalogSort });
        setSort("relevance");
      }
    } else if (!searching) restoreSearchSort();
    setQuery(value);
    setOffset(0);
  }
  function restoreSearchSort() {
    const saved = searchSortRestore;
    if (!saved) return;
    setSearchSortRestore(null);
    if (saved.mode === "catalog") {
      if (sort === "relevance") setSort(saved.sort);
    } else if (installedSort === "relevance") {
      setInstalledSort(saved.sort);
      setInstalledDirection(saved.direction);
    }
  }
  function changeTab(next: LaunchpadTab) {
    if (busy || selection || removal || !canOpenTab(next)) return;
    const nextTarget = next === "automodpack" ? "automodpack" : undefined;
    const nextType = next === "automodpack" ? (autoModpackType ?? "mod") : next;
    changeType(nextType, nextTarget);
  }
  function selectSupportedContent(next?: Platform) {
    if (next?.types.includes(type)) return;
    const stagedType = target && firstAutoModpackType(next);
    if (stagedType) changeType(stagedType, target);
    else changeType(next?.types[0] ?? "modpack", undefined);
  }
  const entries = (installed?.items ?? [])
    .filter((entry) =>
      typeof search === "string"
        ? `${entry.title ?? ""} ${entry.name} ${entry.path} ${entry.author ?? ""}`
            .toLowerCase()
            .includes(filteredQuery.trim().toLowerCase())
        : installedProjectKeys(entry).includes(search.projectKey) ||
          Boolean(entry.sha512 && search.hashes.has(entry.sha512)),
    )
    .filter(
      (entry) =>
        !categoryKey ||
        matchesCategories(entry.categories, categoryKey.split(","), type),
    )
    .sort((a, b) =>
      compareInstalled(
        a,
        b,
        installedSort,
        installedDirection,
        filteredQuery.trim().toLowerCase(),
        type,
      ),
    );
  const total = installedOnly ? entries.length : (results?.total ?? 0);
  const currentOffset = Math.min(
    offset,
    Math.max(0, Math.ceil(total / limit) - 1) * limit,
  );
  useEffect(() => {
    if (installedOnly && installed && offset !== currentOffset)
      setOffset(currentOffset);
  }, [installedOnly, installed, offset, currentOffset]);
  const selectedVersion = versions.find((version) => version.id === versionId);
  const failed = installedOnly ? !installed && scanError : searchError;
  // A missing response is pending even on the first render before effects run.
  const loading =
    !failed &&
    (installedOnly
      ? targetSupported && !installed
      : Boolean(source?.available && supported && !results));
  const keySource = config?.platforms.find((item) => item.id === "curseforge");
  const updateFiltersReady = Boolean(
    contentGameVersion && (!needsLoader || contentLoader),
  );
  const unavailableUpdates = updateFiltersReady
    ? entries.filter(
        (item) =>
          item.platform &&
          item.projectId &&
          (item.updateCheck === "unavailable" ||
            (!scanRefreshing && item.updateCheck === "pending")),
      )
    : [];
  const installedProjects = new Map<string, InstalledItem>();
  const duplicateProjects = new Set<string>();
  function indexInstalledProject(item: InstalledItem) {
    if (!item.platform || !item.projectId) return;
    const key = `${item.platform}:${item.projectId}`;
    const previous = installedProjects.get(key);
    if (!previous) installedProjects.set(key, item);
    else if (previous.path !== item.path) duplicateProjects.add(key);
  }
  for (const item of installed?.items ?? []) {
    indexInstalledProject(item);
    for (const alias of item.catalogAliases ?? []) {
      const matchesUpdateSource =
        alias.platform === item.updateSource?.platform &&
        alias.projectId === item.updateSource.projectId &&
        alias.versionId === item.updateSource.versionId;
      indexInstalledProject({
        ...item,
        ...alias,
        update: matchesUpdateSource ? item.update : undefined,
        updateSource: undefined,
        updateCheck: matchesUpdateSource ? item.updateCheck : undefined,
        updateIssue: matchesUpdateSource ? item.updateIssue : undefined,
      });
    }
  }
  const visibleProjects: {
    project: Project;
    entry?: InstalledItem;
    otherHashes?: Set<string>;
  }[] = installedOnly
    ? entries.slice(currentOffset, currentOffset + limit).map((entry) => ({
        project: {
          id: entry.projectId ?? entry.path,
          platform: entry.platform ?? "",
          title: entry.title ?? entry.name,
          description: entry.path,
          iconUrl: entry.iconUrl,
          author: entry.author,
          authorLinks: entry.authorLinks,
          url: projectPageUrl(entry),
        },
        entry,
      }))
    : (results?.projects ?? []).map((project) => ({
        project: {
          ...project,
          // Older panels returned Modrinth's original publication as releasedAt.
          addedAt:
            project.addedAt ??
            (project.platform === "modrinth" ? project.releasedAt : undefined),
          url: projectPageUrl({ ...project, projectId: project.id }),
        },
        entry: installedProjects.get(`${project.platform}:${project.id}`),
        otherHashes:
          otherModIndex?.api === api && otherModIndex.target === otherModTarget
            ? otherModIndex.projects.get(`${project.platform}:${project.id}`)
            : undefined,
      }));
  const canChoose = installedOnly && type !== "modpack" && allowChanges;
  const visibleChoosable = canChoose
    ? visibleProjects.flatMap(({ entry }) =>
        entry && !pendingPaths.has(entry.path) ? [entry.path] : [],
      )
    : [];
  const visibleChosenCount = visibleChoosable.filter((path) =>
    selectedPaths.has(path),
  ).length;
  const allVisibleChosen =
    visibleChoosable.length > 0 &&
    visibleChosenCount === visibleChoosable.length;
  const selectedAllDisabled =
    selectedItems.length > 0 &&
    selectedItems.every((item) => item.active === false);
  const pluralName = (count: number) =>
    `${count} ${contentName}${count === 1 ? "" : "s"}`;
  const updateSelectedBlock =
    reviewBlock ||
    (busy || !updateFiltersReady
      ? "Wait for Launchpad to finish checking for updates."
      : !selectedUpdates.length
        ? "None of the selected items has an update."
        : selectedUpdates.length > maxBulkUpdates
          ? `Select at most ${maxBulkUpdates} updates at a time.`
          : "");
  const activeSelectedBlock =
    fileChangeBlock ||
    reviewBlock ||
    (busy ? "Wait for the current Launchpad action to finish." : "");
  const removeSelectedBlock =
    reviewBlock ||
    (!canReviewRemoval
      ? "Stop the server in Console before removing files."
      : busy
        ? "Wait for the current Launchpad action to finish."
        : selectedItems.length > 1 && config?.bulkRemoval !== true
          ? "This panel can remove one item at a time. Update the panel to remove several together."
          : selectedItems.length > maxBulkRemovals
            ? `Select at most ${maxBulkRemovals} items to remove at a time.`
            : "");
  const removalCount = removal?.items.length ?? 0;
  // Dependents listed by a blocked batch review that this page knows about.
  const dependentsToAdd = removalPlan?.blocked
    ? removalPlan.dependents.flatMap(({ path }) => {
        const item = installed?.items.find((value) => value.path === path);
        return item &&
          !pendingPaths.has(path) &&
          !removal?.items.some((value) => value.path === path)
          ? [item]
          : [];
      })
    : [];
  function toggleVisibleChosen() {
    setChosen((paths) => {
      for (const path of visibleChoosable)
        if (allVisibleChosen) paths.delete(path);
        else paths.add(path);
    });
  }
  function manageOtherMod(project: Project, hashes: Set<string>) {
    changeTab(otherModTarget === "server" ? "mod" : "automodpack");
    setInstalledOnly(true);
    setQuery({
      title: project.title,
      projectKey: `${project.platform}:${project.id}`,
      hashes,
    });
  }
  function platformName(platformId?: string) {
    return (
      config?.platforms.find((item) => item.id === platformId)?.name ??
      platformId
    );
  }
  const warnings = [
    ...new Set(
      [
        ...(config?.warnings ?? []),
        ...(installedOnly ? (installed?.warnings ?? []) : []),
        ...(!installedOnly ? (results?.warnings ?? []) : []),
      ]
        .map((warning) => warning.trim())
        .filter(Boolean),
    ),
  ];

  function pagination(bottom = false) {
    return (
      <Pagination
        label={bottom ? "Launchpad bottom" : "Launchpad"}
        itemLabel={installedOnly ? "installed items" : "projects"}
        page={Math.floor(currentOffset / limit) + 1}
        pageSize={limit}
        total={total}
        pageSizes={rowsOptions}
        disabled={loading}
        onPageChange={(page) => {
          setOffset((page - 1) * limit);
          if (bottom)
            resultsElement.current?.scrollIntoView({ block: "start" });
        }}
        onPageSizeChange={(value) => {
          setLimit(value);
          setOffset(0);
          if (bottom)
            resultsElement.current?.scrollIntoView({ block: "start" });
          try {
            writePreference("mc-panel.launchpad.rows", String(value));
          } catch {
            /* session only */
          }
        }}
      />
    );
  }

  function bulkActions(bottom: boolean) {
    if (selectedItems.length > 0) {
      return (
        <SelectionActions
          count={selectedItems.length}
          label={contentLabel}
          bottom={bottom}
        >
          <button
            type="button"
            className="btn small"
            disabled={Boolean(busy)}
            onClick={clearChosen}
          >
            Clear
          </button>
          {hasActive && (
            <button
              type="button"
              className="btn small"
              disabled={Boolean(activeSelectedBlock)}
              title={activeSelectedBlock || undefined}
              onClick={() =>
                void setSelectedActive(selectedItems, selectedAllDisabled)
              }
            >
              {selectedAllDisabled ? (
                <Power size={14} />
              ) : (
                <PowerOff size={14} />
              )}
              {selectedAllDisabled ? "Enable" : "Disable"}
            </button>
          )}
          <button
            type="button"
            className="btn danger small"
            disabled={Boolean(removeSelectedBlock)}
            title={removeSelectedBlock || undefined}
            onClick={() => void reviewRemoval(selectedItems, true)}
          >
            <Trash2 size={14} /> Remove
          </button>
          <button
            type="button"
            className="btn primary small"
            disabled={Boolean(updateSelectedBlock)}
            title={updateSelectedBlock || undefined}
            onClick={() => void reviewUpdates(selectedUpdates, true)}
          >
            <RefreshCw size={14} />
            {selectedUpdates.length
              ? `Update ${selectedUpdates.length}`
              : "Update"}
          </button>
        </SelectionActions>
      );
    }
    const limited = availableUpdates.length > maxBulkUpdates;
    const updateLabel = limited
      ? `Update first ${maxBulkUpdates}`
      : "Update all";
    const availableLabel = limited
      ? ` (${availableUpdates.length} available)`
      : "";
    return (
      <button
        className="btn primary"
        aria-label={`${updateLabel}${availableLabel}${bottom ? " from bottom toolbar" : ""}`}
        title={limited ? updateLabel + availableLabel : undefined}
        disabled={
          Boolean(reviewBlock) ||
          Boolean(busy) ||
          !updateFiltersReady ||
          !installed?.items.some((item) => item.update)
        }
        onClick={() => void reviewAllUpdates()}
      >
        <RefreshCw size={15} />
        <span>
          {updateLabel}
          {limited && (
            <span className="launchpad-available-count">{availableLabel}</span>
          )}
        </span>
      </button>
    );
  }

  function toolbar(bottom = false) {
    const sortId = bottom
      ? "launchpad-bottom-installed-sort"
      : "launchpad-installed-sort";
    return (
      <div
        className={`panel launchpad-toolbar${bottom ? " launchpad-toolbar-bottom launchpad-pagination-footer" : ""}`}
        role="group"
        aria-label={
          bottom ? "Launchpad bottom controls" : "Launchpad top controls"
        }
      >
        {pagination(bottom)}
        <SearchField
          className="launchpad-search page-search"
          aria-label={bottom ? "Search bottom Launchpad" : "Search Launchpad"}
          clearLabel={bottom ? "Clear bottom search" : "Clear search"}
          placeholder={`Search ${contentLabel.toLowerCase()}…`}
          value={query}
          onValueChange={changeSearch}
        />
        <div className="launchpad-sort-group">
          {installedOnly ? (
            <div className="launchpad-sort">
              <label htmlFor={sortId}>Sort by</label>
              <select
                id={sortId}
                aria-label={
                  bottom
                    ? "Sort bottom installed content"
                    : "Sort installed content"
                }
                value={
                  installedSortOptions.some((item) => item.id === installedSort)
                    ? installedSort
                    : ""
                }
                onChange={(event) => {
                  setInstalledSort(event.target.value as InstalledSort);
                  setInstalledDirection(
                    defaultInstalledDirection(
                      event.target.value as InstalledSort,
                    ),
                  );
                  setOffset(0);
                }}
              >
                {!installedSortOptions.some(
                  (item) => item.id === installedSort,
                ) && (
                  <option value="" disabled>
                    Column order
                  </option>
                )}
                {installedSortOptions.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn icon"
                aria-label={
                  bottom
                    ? "Reverse bottom installed sort order"
                    : "Reverse installed sort order"
                }
                title={
                  installedDirection === "asc"
                    ? "Ascending — click for descending"
                    : "Descending — click for ascending"
                }
                onClick={() => {
                  setInstalledDirection((current) =>
                    current === "asc" ? "desc" : "asc",
                  );
                  setOffset(0);
                }}
              >
                {installedDirection === "asc" ? (
                  <ArrowUp size={14} />
                ) : (
                  <ArrowDown size={14} />
                )}
              </button>
            </div>
          ) : sortOptions.length > 0 && source?.available && supported ? (
            <label className="launchpad-sort">
              Sort by
              <select
                aria-label={bottom ? "Sort bottom Launchpad" : "Sort Launchpad"}
                value={catalogSort}
                onChange={(event) => {
                  setSort(event.target.value);
                  setOffset(0);
                }}
              >
                {sortOptions.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {["mod", "resourcepack", "shader"].includes(type) &&
            (installedOnly ||
              (source?.available &&
                supported &&
                allCategoriesFor(type).some((category) =>
                  supportsCategory(category.id, platform, type),
                ))) && (
              <LaunchpadCategoryFilters
                key={`${contentKey}:${bottom}`}
                type={type}
                bottom={bottom}
                selected={categoryKey ? categoryKey.split(",") : []}
                platform={installedOnly ? undefined : platform}
                onChange={(next) => {
                  setCategories(next);
                  setOffset(0);
                }}
              />
            )}
        </div>
        <div
          className={`launchpad-toolbar-actions${canChoose ? " selectable" : ""}`}
        >
          {canChoose && !bottom && (
            <span className="launchpad-sr-only" aria-live="polite">
              {selectedItems.length} selected
            </span>
          )}
          {canChoose && bulkActions(bottom)}
          <Switch
            label="Installed only"
            aria-label={
              bottom
                ? "Show bottom installed content"
                : "Show installed content"
            }
            checked={installedOnly}
            onCheckedChange={(checked) => {
              restoreSearchSort();
              setInstalledOnly(checked);
              setOffset(0);
              setQuery("");
              if (!checked) selectSupportedContent(source);
            }}
          />
          <RefreshButton
            label={
              bottom
                ? "Refresh bottom Launchpad and check updates"
                : "Refresh Launchpad and check updates"
            }
            refreshing={checkingForUpdates || loading}
            tooltip={() =>
              refreshedTooltip(lastRefreshedAt, checkingForUpdates)
            }
            onRefresh={refreshInstalled}
            notify={notify}
          />
        </div>
      </div>
    );
  }

  function installedHeading(id: InstalledSort, label: string, column: string) {
    const selected = installedSort === id;
    const nextDirection = selected
      ? installedDirection === "asc"
        ? "desc"
        : "asc"
      : defaultInstalledDirection(id);
    return (
      <button
        type="button"
        className={`launchpad-column-heading launchpad-column-${column}`}
        aria-label={`Sort by ${label}`}
        aria-pressed={selected}
        aria-description={
          selected
            ? `${installedDirection === "asc" ? "Ascending" : "Descending"}. Updates always appear first.`
            : "Updates always appear first."
        }
        title={`Sort ${label.toLowerCase()} ${nextDirection === "asc" ? "ascending" : "descending"}`}
        onClick={() => {
          setInstalledSort(id);
          setInstalledDirection(nextDirection);
          setOffset(0);
        }}
      >
        {label}
        {selected ? (
          installedDirection === "asc" ? (
            <ArrowUp size={13} />
          ) : (
            <ArrowDown size={13} />
          )
        ) : (
          <ArrowUpDown size={13} />
        )}
      </button>
    );
  }

  function columnHeading(
    id: InstalledSort,
    label: string,
    column: string,
    catalogId = id as string,
  ) {
    if (installedOnly) return installedHeading(id, label, column);
    if (!sortOptions.some((option) => option.id === catalogId))
      return <span className={`launchpad-column-${column}`}>{label}</span>;
    const selected = catalogSort === catalogId;
    const ascending = ["name", "author", "category"].includes(catalogId);
    return (
      <button
        type="button"
        className={`launchpad-column-heading launchpad-column-${column}`}
        aria-label={`Sort by ${label}`}
        aria-pressed={selected}
        title={`Sort ${label.toLowerCase()} ${ascending ? "ascending" : "descending"}`}
        onClick={() => {
          setSort(catalogId);
          setOffset(0);
        }}
      >
        {label}
        {selected ? (
          ascending ? (
            <ArrowUp size={13} />
          ) : (
            <ArrowDown size={13} />
          )
        ) : (
          <ArrowUpDown size={13} />
        )}
      </button>
    );
  }

  if (!config)
    return (
      <div className="management-page launchpad-page">
        <div className="page-heading">
          <h1>Launchpad</h1>
        </div>
        {configLoading ? (
          <span className="launchpad-sr-only" role="status">
            Loading Launchpad…
          </span>
        ) : (
          <StatePanel
            variant="error"
            title="Unable to load Launchpad"
            message={configError}
            onRetry={() => void loadConfig(true)}
          />
        )}
      </div>
    );

  return (
    <div className="management-page launchpad-page">
      <div className="page-heading management-heading">
        <div>
          <h1>Launchpad</h1>
        </div>
        {permissions === undefined && (
          <button
            className="btn"
            onClick={() => {
              setApiKey("");
              setSettingsError("");
              setSettingsOpen(true);
            }}
          >
            <KeyRound size={15} /> Platform settings
          </button>
        )}
      </div>
      <div className="panel launchpad-filters">
        <label>
          Platform
          <select
            aria-label="Platform"
            value={installedOnly ? "all" : platform}
            disabled={installedOnly}
            title={
              installedOnly
                ? "Shows installed content from every platform. Update checks use verified listings."
                : undefined
            }
            onChange={(event) => {
              const next = config.platforms.find(
                (item) => item.id === event.target.value,
              );
              setPlatform(event.target.value);
              if (type === "shader" && event.target.value === "curseforge")
                setLoader("");
              restoreSearchSort();
              setQuery("");
              setOffset(0);
              selectSupportedContent(next);
            }}
          >
            {installedOnly && <option value="all">All platforms</option>}
            {config.platforms.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Minecraft version
          <select
            aria-label="Minecraft version"
            disabled={installedOnly && Boolean(config.gameVersion)}
            aria-describedby={
              installedOnly && !updateFiltersReady && type !== "modpack"
                ? "launchpad-update-target"
                : undefined
            }
            aria-invalid={
              installedOnly && type !== "modpack" && !contentGameVersion
            }
            value={installedOnly ? contentGameVersion : gameVersion}
            onChange={(event) => {
              setGameVersion(event.target.value);
              setOffset(0);
            }}
          >
            <option value="">All versions</option>
            {minecraftVersions.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <label>
          Loader
          <select
            aria-label="Loader"
            disabled={
              type === "resourcepack" ||
              (!installedOnly && shaderCatalogLoaderUnavailable) ||
              (installedOnly &&
                Boolean(config.loader && loaders.includes(config.loader)))
            }
            aria-describedby={
              installedOnly && !updateFiltersReady && type !== "modpack"
                ? "launchpad-update-target"
                : undefined
            }
            aria-invalid={
              installedOnly &&
              needsLoader &&
              type !== "modpack" &&
              !contentLoader
            }
            value={installedOnly ? contentLoader : catalogLoader}
            title={
              !installedOnly && shaderCatalogLoaderUnavailable
                ? "CurseForge does not offer shader loader search filters."
                : undefined
            }
            onChange={(event) => {
              setLoader(event.target.value);
              setOffset(0);
            }}
          >
            <option value="">
              {type === "resourcepack" ? "Not applicable" : "All loaders"}
            </option>
            {loaders.map((value) => (
              <option key={value} value={value}>
                {loaderName(value)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div
        className="launchpad-tabs"
        role="tablist"
        aria-label="Content type"
        ref={tabs}
      >
        {kinds.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            role="tab"
            id={`launchpad-tab-${id}`}
            aria-selected={activeTab === id}
            aria-controls="launchpad-results"
            tabIndex={activeTab === id ? 0 : -1}
            disabled={Boolean(busy) || !canOpenTab(id)}
            title={
              canOpenTab(id)
                ? undefined
                : id === "automodpack"
                  ? `${source?.name ?? "This platform"} does not offer mods, resource packs, or shader packs.`
                  : `${source?.name ?? "This platform"} does not offer ${label.toLowerCase()}.`
            }
            onClick={() => changeTab(id)}
            onKeyDown={(event) => {
              if (
                !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
              )
                return;
              event.preventDefault();
              const supportedKinds = kinds.filter((item) =>
                canOpenTab(item.id),
              );
              const current = supportedKinds.findIndex(
                (item) => item.id === activeTab,
              );
              const index =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? supportedKinds.length - 1
                    : (current +
                        (event.key === "ArrowRight" ? 1 : -1) +
                        supportedKinds.length) %
                      supportedKinds.length;
              const next = supportedKinds[index];
              if (next) {
                changeTab(next.id);
                tabs.current
                  ?.querySelector<HTMLButtonElement>(
                    `#launchpad-tab-${next.id}`,
                  )
                  ?.focus();
              }
            }}
          >
            <Icon size={16} />
            {label}
          </button>
        ))}
      </div>
      {statusStale && status && (
        <div className="launchpad-inline-notice" role="status">
          <Info size={17} />
          <span>
            Reconnecting to the server. Last known status: {status}. File
            changes are checked again before they run.
          </span>
        </div>
      )}
      {installedOnly && !updateFiltersReady && type !== "modpack" && (
        <div
          className="launchpad-inline-notice"
          id="launchpad-update-target"
          role="status"
        >
          <Info size={17} />
          <span>
            Choose this server’s Minecraft version
            {needsLoader ? " and loader" : ""} above to check for updates.
          </span>
        </div>
      )}
      {status !== "offline" && (
        <div className="launchpad-inline-notice">
          <Info size={17} />
          <div>
            {status === "running" && liveContentChanges
              ? type === "modpack"
                ? "You can review modpacks while the server is running. Stop the server before confirming an installation."
                : "You can change content while the server is running. Restart the server to load your changes."
              : fileChangeBlock}{" "}
            <a href="#console">Open Console</a>
          </div>
        </div>
      )}
      {target === "automodpack" && (
        <div
          className="launchpad-automodpack-selector"
          role="group"
          aria-label="AutoModpack content"
        >
          {autoModpackKinds.map(({ id, label }) => (
            <button
              type="button"
              key={id}
              aria-pressed={type === id}
              disabled={
                Boolean(busy) || (!installedOnly && !source?.types.includes(id))
              }
              onClick={() => changeType(id, target)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {checkingForUpdates && (
        <div
          className="launchpad-sr-only"
          role="status"
          aria-label="Installed content refresh"
        >
          {checkStatus}
        </div>
      )}
      {toolbar()}
      {job && (
        <div
          className="panel launchpad-job"
          role="status"
          aria-label="Installation status"
        >
          <div className="launchpad-job-heading">
            {working ? (
              <LoaderCircle size={20} className="spin" />
            ) : job.status === "completed" ? (
              <Check size={20} />
            ) : (
              <AlertCircle size={20} />
            )}
            <div>
              <strong>
                {unconfirmedPlanId
                  ? "Reconnecting to MC Panel"
                  : working
                    ? "Installing server content"
                    : job.status === "completed"
                      ? "Installation completed"
                      : job.cancelled
                        ? "Installation cancelled"
                        : "Installation failed"}
              </strong>
              <p role={failedRetry ? "alert" : undefined}>
                {unconfirmedPlanId
                  ? "Checking whether your download started."
                  : failedRetry?.message || job.error || job.message}
              </p>
              {job.retainedRecoveryPath && (
                <p>Recovery copies: {job.retainedRecoveryPath}</p>
              )}
              {job.status === "completed" &&
                Boolean(job.recoveryEntries?.length) &&
                (permissions === undefined ||
                  permissions.includes("backup.read")) && (
                  <a href="#files?recycle=1">
                    View replaced files in Recycle Bin
                  </a>
                )}
            </div>
            {job.status === "failed" &&
              job.retryable &&
              job.retryInput &&
              !unconfirmedPlanId && (
                <button
                  className="btn"
                  disabled={!canRetry || Boolean(busy)}
                  onClick={() => void retryDownload()}
                >
                  Retry download
                </button>
              )}
            {working && job.cancellable && allowChanges && (
              <button
                className="btn"
                disabled={jobAction}
                onClick={() => void actOnJob("cancel")}
              >
                Cancel installation
              </button>
            )}
            {job.recoveryRequired && canRecover && (
              <button
                className="btn"
                disabled={jobAction}
                onClick={() => void actOnJob("recover")}
              >
                Retry recovery
              </button>
            )}
            {!working &&
              !unconfirmedPlanId &&
              !job.recoveryRequired &&
              (permissions === undefined ||
                permissions.includes("file.update")) && (
                <button
                  className="btn icon"
                  aria-label="Dismiss installation status"
                  disabled={busy === "install"}
                  onClick={() => {
                    const currentSession = session.current;
                    void post(
                      `/launchpad/jobs/${encodeURIComponent(job.id)}/dismiss`,
                    )
                      .then(() => {
                        if (currentSession === session.current) {
                          jobEpoch.current++;
                          rememberDismissedJob(viewKey, job.id);
                          setJob((current) =>
                            current?.id === job.id ? null : current,
                          );
                        }
                      })
                      .catch((cause) => notify(messageOf(cause), true));
                  }}
                >
                  <X size={16} />
                </button>
              )}
          </div>
          {working && (
            <progress
              aria-label="Installation progress"
              max={Math.max(1, job.progress?.total ?? job.total)}
              value={
                job.progress?.total
                  ? job.progress.completed
                  : job.total > 0
                    ? job.completed
                    : undefined
              }
            />
          )}
          {timedJobId && (
            <DismissCountdown
              key={`${viewKey}:${timedJobId}:${canDismissJob}`}
              durationMs={notificationDurationMs}
            />
          )}
          {working && jobError && (
            <div className="launchpad-error" role="alert">
              <span>{jobError} Reconnecting to MC Panel automatically.</span>
            </div>
          )}
        </div>
      )}
      {!job && jobError && (
        <StatePanel
          variant="error"
          title="Installation status unavailable"
          message={jobError}
          retryDisabled={checkingForUpdates}
          onRetry={() => {
            setJobError("");
            void refreshInstalled();
          }}
        />
      )}
      {configError && (
        <div className="launchpad-error" role="alert">
          <AlertCircle size={16} />
          <span>{configError}</span>
          <button className="btn" onClick={() => void loadConfig()}>
            Try again
          </button>
        </div>
      )}
      {warnings.length > 0 && (
        <div className="launchpad-inline-notice launchpad-notices">
          <Info size={16} />
          {warnings.length === 1 && warnings[0].length <= 240 ? (
            <div>{warnings[0]}</div>
          ) : (
            <details className="launchpad-update-issues">
              <summary>
                {warnings.length} provider or file{" "}
                {warnings.length === 1 ? "notice" : "notices"}
                {installedOnly ? " — installed files remain available" : ""}
              </summary>
              <ul aria-label="Provider and file notices" tabIndex={0}>
                {warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {scanError && installedOnly && installed && (
        <div className="launchpad-error" role="alert">
          <AlertCircle size={16} />
          <span>{scanError}</span>
          <button
            className="btn"
            disabled={checkingForUpdates}
            onClick={() => void refreshInstalled()}
          >
            Try again
          </button>
        </div>
      )}
      {installedOnly && !scanError && unavailableUpdates.length > 0 && (
        <div className="launchpad-error launchpad-update-warning" role="alert">
          <AlertCircle size={16} />
          <div className="launchpad-update-warning-body">
            <span>
              Could not check updates for {unavailableUpdates.length} installed{" "}
              {unavailableUpdates.length === 1 ? "item" : "items"}.
            </span>
            <details className="launchpad-update-issues">
              <summary>View affected files</summary>
              <ul
                aria-label="Files with unavailable update checks"
                tabIndex={0}
              >
                {unavailableUpdates.map((item) => (
                  <li key={item.path}>
                    <strong>{item.title?.trim() || item.name}</strong>
                    <code>{item.path}</code>
                    <p>
                      {item.updateIssue ||
                        "No verified update result is available for this file. Retry the check."}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          </div>
          <button
            className="btn"
            disabled={checkingForUpdates}
            onClick={() => void refreshInstalled()}
          >
            Try again
          </button>
        </div>
      )}
      <section
        ref={resultsElement}
        id="launchpad-results"
        className="launchpad-results"
        role="tabpanel"
        aria-labelledby={`launchpad-tab-${activeTab}`}
        aria-busy={loading}
      >
        {!targetSupported ? (
          <StatePanel
            variant="empty"
            icon={<Info size={27} />}
            title="Update this MC Panel to use AutoModpack"
            message="The selected panel needs an update before it can manage AutoModpack folders. Install the latest MC Panel update on that computer, then refresh Launchpad."
          />
        ) : !installedOnly && (!source?.available || !supported) ? (
          <StatePanel
            variant="empty"
            icon={<SlidersHorizontal size={25} />}
            title={`${source?.name ?? "Platform"} ${supported ? "is unavailable" : "does not offer this content"}`}
            message={
              source?.reason || "Choose another platform or content type."
            }
            action={
              permissions === undefined &&
              source?.requiresKey && (
                <button
                  className="btn primary"
                  onClick={() => {
                    setSettingsError("");
                    setApiKey("");
                    setSettingsOpen(true);
                  }}
                >
                  <KeyRound size={15} /> Configure API key
                </button>
              )
            }
          />
        ) : failed && !visibleProjects.length ? (
          <StatePanel
            variant="error"
            title={`Unable to load ${installedOnly ? "installed content" : "projects"}`}
            message={failed}
            retryDisabled={installedOnly && checkingForUpdates}
            onRetry={() => {
              if (installedOnly) void refreshInstalled();
              else reloadContent();
            }}
          />
        ) : (
          <>
            {failed && (
              <StatePanel
                variant="error"
                title="Projects could not be refreshed"
                message={failed}
                onRetry={reloadContent}
              />
            )}
            <div
              className={`launchpad-installed-list${hasActive ? " has-active" : ""}`}
              tabIndex={0}
              role="region"
              aria-label={
                installedOnly
                  ? "Installed content list"
                  : "Catalog content list"
              }
            >
              <div
                className="launchpad-installed-header"
                role="group"
                aria-label={
                  installedOnly
                    ? "Sort installed content columns"
                    : "Sort catalog content columns"
                }
              >
                {canChoose ? (
                  <span className="launchpad-column-name launchpad-selection-name">
                    <input
                      className="launchpad-select"
                      type="checkbox"
                      aria-label="Select all items on this page"
                      title="Select all items on this page"
                      checked={allVisibleChosen}
                      aria-checked={
                        visibleChosenCount > 0 && !allVisibleChosen
                          ? "mixed"
                          : allVisibleChosen
                      }
                      ref={(input) => {
                        if (input)
                          input.indeterminate =
                            visibleChosenCount > 0 && !allVisibleChosen;
                      }}
                      disabled={!visibleChoosable.length}
                      onChange={toggleVisibleChosen}
                    />
                    {columnHeading("name", "Name", "name")}
                  </span>
                ) : (
                  columnHeading("name", "Name", "name")
                )}
                <span className="launchpad-column-action">Action</span>
                {columnHeading("author", "Author", "author")}
                {hasActive && columnHeading("active", "Active", "active")}
                {columnHeading(
                  "added",
                  "Date added",
                  "added",
                  // CurseForge's "newest" orders releases, not project creation.
                  platform === "curseforge" ? "added" : "newest",
                )}
                {columnHeading(
                  "modified",
                  "Date modified",
                  "modified",
                  "updated",
                )}
              </div>
              {!loading && visibleProjects.length === 0 && (
                <p className="launchpad-empty-results" role="status">
                  {installedOnly
                    ? "No installed content matches"
                    : "No projects found"}
                </p>
              )}
              {visibleProjects.map(({ project, entry, otherHashes }) => (
                <article
                  className={`panel launchpad-project launchpad-installed-row${entry && selectedPaths.has(entry.path) ? " launchpad-row-selected" : ""}`}
                  key={entry?.path ?? `${project.platform}:${project.id}`}
                  aria-label={project.title}
                >
                  <div className="launchpad-project-main">
                    {canChoose && (
                      <input
                        className="launchpad-select"
                        type="checkbox"
                        aria-label={`Select ${project.title}`}
                        title={
                          entry && pendingPaths.has(entry.path)
                            ? "This file is being refreshed"
                            : `Select ${project.title}`
                        }
                        checked={Boolean(
                          entry && selectedPaths.has(entry.path),
                        )}
                        disabled={!entry || pendingPaths.has(entry.path)}
                        onChange={() =>
                          entry &&
                          setChosen((paths) => {
                            if (paths.has(entry.path)) paths.delete(entry.path);
                            else paths.add(entry.path);
                          })
                        }
                      />
                    )}
                    <ProjectIcon url={project.iconUrl} />
                    <div className="launchpad-project-body">
                      <div className="launchpad-project-title">
                        <h3 aria-label={project.title}>
                          {project.url && /^https:\/\//i.test(project.url) ? (
                            <a
                              className="launchpad-project-link"
                              href={project.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Open ${project.title} project page`}
                            >
                              {project.title}
                            </a>
                          ) : (
                            project.title
                          )}
                        </h3>
                        {entry && (
                          <span className="launchpad-badge">
                            {entry.platform && entry.projectId
                              ? "Installed"
                              : "Unidentified file"}
                          </span>
                        )}
                        {otherHashes && (
                          <span className="launchpad-badge">
                            Installed in {otherModLabel}
                          </span>
                        )}
                        {entry?.active === false && hasActive && (
                          <span className="launchpad-badge">Disabled</span>
                        )}
                        {installedOnly && entry?.platform && (
                          <span className="launchpad-badge">
                            {platformName(entry.platform)}
                          </span>
                        )}
                        {entry &&
                          duplicateProjects.has(
                            `${entry.platform}:${entry.projectId}`,
                          ) && (
                            <span className="launchpad-badge update">
                              Duplicate — remove one
                            </span>
                          )}
                        {entry && pendingPaths.has(entry.path) && (
                          <span className="launchpad-badge">
                            Refreshing file…
                          </span>
                        )}
                      </div>
                      <p>{project.description || "No description provided."}</p>
                      <div className="launchpad-project-meta">
                        {typeof project.downloads === "number" && (
                          <span>
                            <Download size={13} />
                            {new Intl.NumberFormat(undefined, {
                              notation: "compact",
                              maximumFractionDigits: 1,
                            }).format(project.downloads)}{" "}
                            downloads
                          </span>
                        )}
                        {entry?.versionName && (
                          <span>Installed: {entry.versionName}</span>
                        )}
                        {entry &&
                          updateCheckLabel(
                            entry,
                            updateFiltersReady,
                            scanRefreshing,
                            platformName(entry.updateSource?.platform),
                          ) && (
                            <span
                              className={
                                entry.updateCheck === "unlisted"
                                  ? "launchpad-badge"
                                  : undefined
                              }
                            >
                              {updateCheckLabel(
                                entry,
                                updateFiltersReady,
                                scanRefreshing,
                                platformName(entry.updateSource?.platform),
                              )}
                            </span>
                          )}
                        {!entry?.platform && entry && (
                          <span>
                            {scanRefreshing
                              ? "Checking this file’s project details..."
                              : "Could not identify this file for automatic updates."}
                          </span>
                        )}
                      </div>
                      {entry?.updateIssue &&
                        entry.platform &&
                        entry.projectId &&
                        (entry.updateCheck === "unavailable" ||
                          entry.updateCheck === "unlisted") &&
                        updateFiltersReady && (
                          <div className="launchpad-project-issue">
                            {entry.updateIssue}
                          </div>
                        )}
                    </div>
                  </div>
                  <div className="launchpad-installed-author">
                    <ProjectAuthors project={project} />
                  </div>
                  <div className="launchpad-project-action">
                    {(otherHashes ||
                      !entry ||
                      (entry.platform && entry.projectId)) && (
                      <div className="launchpad-version-action">
                        {(!otherHashes || entry) && (
                          <button
                            className={`btn ${entry && !entry.update ? "" : "primary"}`}
                            aria-label={`${entry?.update ? "Update" : entry ? "Choose version for" : "Install"} ${project.title}`}
                            aria-description={
                              entry?.updateSource
                                ? `Versions from ${platformName(entry.updateSource.platform)}`
                                : undefined
                            }
                            disabled={
                              !allowChanges ||
                              working ||
                              Boolean(busy) ||
                              Boolean(entry && pendingPaths.has(entry.path)) ||
                              !config.platforms.find(
                                (item) =>
                                  item.id ===
                                  (entry?.updateSource?.platform ??
                                    project.platform),
                              )?.available
                            }
                            onClick={() => chooseProject(project, entry)}
                          >
                            {entry?.update ? (
                              <RefreshCw size={15} />
                            ) : (
                              <Download size={15} />
                            )}
                            {entry?.update
                              ? "Update"
                              : entry
                                ? "Versions"
                                : "Install"}
                          </button>
                        )}
                        {entry?.update && (
                          <div className="launchpad-available-version">
                            Available:{" "}
                            {entry.update.version || entry.update.name}
                          </div>
                        )}
                        {otherHashes && (
                          <button
                            type="button"
                            className="btn launchpad-manage-mod"
                            disabled={
                              Boolean(busy) ||
                              Boolean(selection) ||
                              Boolean(removal)
                            }
                            onClick={() => manageOtherMod(project, otherHashes)}
                          >
                            <OtherModIcon size={15} /> Manage in {otherModLabel}
                          </button>
                        )}
                      </div>
                    )}
                    {entry && type !== "modpack" && (
                      <>
                        {hasActive && (
                          <Switch
                            className="launchpad-active"
                            aria-label={`Active: ${project.title}`}
                            label={null}
                            checked={entry.active !== false}
                            disabled={
                              !canInstall ||
                              Boolean(busy) ||
                              pendingPaths.has(entry.path)
                            }
                            title={
                              fileChangeBlock ||
                              `${entry.active === false ? "Enable" : "Disable"} ${project.title}`
                            }
                            onCheckedChange={(active) =>
                              void setModActive(entry, active)
                            }
                          />
                        )}
                        <button
                          type="button"
                          className="btn launchpad-remove"
                          aria-label={`Remove ${project.title}`}
                          title={`Review ${contentName} removal`}
                          disabled={
                            !canReviewRemoval ||
                            Boolean(busy) ||
                            pendingPaths.has(entry.path)
                          }
                          onClick={() => void reviewRemoval([entry])}
                        >
                          <Trash2 size={14} /> Remove
                        </button>
                      </>
                    )}
                    {hasActive && !entry && (
                      <span
                        className="launchpad-active launchpad-empty-cell"
                        aria-label={
                          otherHashes
                            ? target
                              ? "Not installed in AutoModpack"
                              : "Not installed in server Mods"
                            : "Not installed"
                        }
                      >
                        —
                      </span>
                    )}
                    <InstalledDate
                      value={installedOnly ? entry?.addedAt : project.addedAt}
                      kind="added"
                    />
                    <InstalledDate
                      value={
                        installedOnly ? entry?.modifiedAt : project.updatedAt
                      }
                      kind="modified"
                    />
                  </div>
                </article>
              ))}
            </div>
          </>
        )}
      </section>
      {toolbar(true)}

      <dialog
        className="modal management-dialog launchpad-dialog"
        ref={dialog}
        aria-labelledby="launchpad-install-title"
        onCancel={(event) => {
          event.preventDefault();
          closeSelection();
        }}
      >
        <form onSubmit={preview}>
          <div className="management-dialog-heading">
            <span className="management-icon">
              <Package size={22} />
            </span>
            <button
              type="button"
              className="btn icon"
              aria-label="Close installation dialog"
              disabled={busy === "install"}
              onClick={closeSelection}
            >
              <X size={18} />
            </button>
          </div>
          <h2 id="launchpad-install-title">
            {plan
              ? "Review installation"
              : selection?.bulk || selection?.installed?.update
                ? "Update content"
                : selection?.installed
                  ? "Choose version"
                  : "Install content"}
          </h2>
          <div className="launchpad-step">
            <span>Step {plan ? "2" : "1"} of 2</span>
            <span>
              {plan
                ? type === "modpack"
                  ? "Review modpack"
                  : "Review file changes"
                : "Select a version"}
            </span>
          </div>
          <p className="management-dialog-description">
            {selection?.project.url &&
            /^https:\/\//i.test(selection.project.url) ? (
              <a
                className="launchpad-project-link"
                href={selection.project.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Open ${selection.project.title} project page`}
              >
                {selection.project.title}
              </a>
            ) : (
              selection?.project.title
            )}
          </p>
          {!plan && selection?.bulk ? (
            <p role="status">
              {busy
                ? selection.chosen
                  ? "Preparing the selected updates for one installation…"
                  : "Preparing all updates for one installation…"
                : selection.chosen
                  ? "Review the selected updates together."
                  : "Review all available updates together."}
            </p>
          ) : !plan ? (
            <>
              <div className="form-field">
                <label htmlFor="launchpad-target-loader">Target loader</label>
                <select
                  id="launchpad-target-loader"
                  value={targetLoader}
                  required={needsLoader}
                  aria-invalid={needsLoader && !targetLoader}
                  aria-describedby={
                    needsLoader && !targetLoader
                      ? "launchpad-loader-notice"
                      : undefined
                  }
                  disabled={Boolean(busy) || type === "resourcepack"}
                  onChange={(event) => setTargetLoader(event.target.value)}
                >
                  <option value="">
                    {type === "resourcepack"
                      ? "Not applicable"
                      : needsLoader
                        ? "Not selected"
                        : "All loaders"}
                  </option>
                  {loaders.map((value) => (
                    <option key={value} value={value}>
                      {loaderName(value)}
                    </option>
                  ))}
                </select>
                {needsLoader && !targetLoader && (
                  <p
                    id="launchpad-loader-notice"
                    className="management-warning"
                  >
                    Choose a loader to filter compatible versions.
                  </p>
                )}
              </div>
              <div className="form-field">
                <label htmlFor="launchpad-target-minecraft">
                  Target Minecraft version
                </label>
                <select
                  id="launchpad-target-minecraft"
                  value={targetVersion}
                  required
                  disabled={Boolean(busy)}
                  onChange={(event) => setTargetVersion(event.target.value)}
                >
                  <option value="">Select Minecraft version</option>
                  {minecraftVersions.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </div>
              {versionsLoading ? (
                <p role="status">Loading compatible versions...</p>
              ) : versionsError ? (
                <div className="launchpad-error" role="alert">
                  <span>{versionsError}</span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setVersionReload((value) => value + 1)}
                  >
                    Try again
                  </button>
                </div>
              ) : (
                <div className="form-field">
                  <label htmlFor="launchpad-target-version">
                    Project version
                  </label>
                  <select
                    id="launchpad-target-version"
                    value={versionId}
                    disabled={Boolean(busy)}
                    required
                    onChange={(event) => setVersionId(event.target.value)}
                  >
                    <option value="">
                      {versions.length
                        ? "Select a version"
                        : "No compatible versions available"}
                    </option>
                    {versions.map((version) => (
                      <option
                        key={version.id}
                        value={version.id}
                        disabled={!version.downloadable}
                      >
                        {version.name || version.version}
                        {version.id === selection?.installed?.versionId
                          ? " · Installed"
                          : ""}
                        {!version.downloadable
                          ? " · Manual download required"
                          : ""}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {selectedVersion && (
                <div className="launchpad-version-details">
                  <span>{selectedVersion.gameVersions.join(", ")}</span>
                  <span>
                    {selectedVersion.loaders.map(loaderName).join(", ")}
                  </span>
                  {selectedVersion.publishedAt && (
                    <span>
                      Published{" "}
                      {new Date(
                        selectedVersion.publishedAt,
                      ).toLocaleDateString()}
                    </span>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="management-dialog-description">
                {type === "modpack" ? (
                  <>
                    <strong>{plan.versionName}</strong> will be installed into a
                    clean server folder.
                  </>
                ) : plan.files.length ? (
                  <>
                    <strong>{plan.versionName}</strong> will make these changes
                    to this server.
                    {status === "running" &&
                      liveContentChanges &&
                      " Restart the server to load your changes."}
                  </>
                ) : (
                  <>
                    No file changes are needed for{" "}
                    <strong>{plan.versionName}</strong>.
                  </>
                )}
              </p>
              {type === "modpack" && (
                <div
                  className="launchpad-pack-summary"
                  role="group"
                  aria-label="Modpack installation summary"
                >
                  <span>
                    <strong>
                      {plan.summary?.fileCount ?? plan.files.length}
                    </strong>{" "}
                    files
                  </span>
                  <span>
                    <strong>
                      {formatBytes(
                        plan.summary?.totalBytes ??
                          plan.files.reduce(
                            (total, file) => total + file.size,
                            0,
                          ),
                      )}
                    </strong>{" "}
                    download
                  </span>
                  {plan.runtime && (
                    <span className="launchpad-pack-runtime">
                      <strong>
                        {plan.runtime.software ||
                          loaderName(plan.runtime.provider)}
                      </strong>{" "}
                      {plan.runtime.version} · Build {plan.runtime.build}
                    </span>
                  )}
                </div>
              )}
              {type !== "modpack" &&
                (plan.files.length > 0 ||
                  Boolean(plan.bundledDependencies?.length)) && (
                  <ul
                    className="launchpad-review-files"
                    aria-label="Installation files"
                    tabIndex={0}
                  >
                    {plan.files.map((file) => (
                      <li key={file.path}>
                        <span>
                          {file.path}
                          {file.previousPath &&
                            file.previousPath !== file.path && (
                              <small className="launchpad-previous-path">
                                Replaces {file.previousPath}
                              </small>
                            )}
                        </span>
                        <span
                          className={`launchpad-badge ${file.action === "replace" ? "update" : ""}`}
                        >
                          {file.action === "replace" ? "Replace" : "Install"}
                        </span>
                        <span>{formatBytes(file.size)}</span>
                      </li>
                    ))}
                    {plan.bundledDependencies?.map((dependency, index) => (
                      <li
                        key={`bundled:${dependency.bundledWith}:${dependency.path}:${index}`}
                      >
                        <span>
                          {dependency.title}
                          {dependency.version ? ` ${dependency.version}` : ""}
                          <small className="launchpad-previous-path">
                            Included in{" "}
                            {dependency.bundledWith.split(/[\\/]/).pop()}
                            {dependency.serverCompatible === false
                              ? " · Not active on the server"
                              : ""}
                          </small>
                        </span>
                        <span className="launchpad-badge">Included</span>
                      </li>
                    ))}
                  </ul>
                )}
              {plan.warnings
                .filter((warning) => {
                  // Older remote panels can still send dependency-range advisories.
                  if (type === "mod")
                    return !/^(?:These updates may not satisfy required mod dependencies|Dependency compatibility could not be verified):/i.test(
                      warning,
                    );
                  return (
                    type !== "modpack" ||
                    !/^(?:Skipped |Preserved server data:)/i.test(warning)
                  );
                })
                .map((warning) => (
                  <p className="launchpad-review-warning" key={warning}>
                    {warning}
                  </p>
                ))}
              {Boolean(plan.unavailableDependencies?.length) && (
                <div className="launchpad-inline-notice launchpad-dependency-notice">
                  <AlertCircle size={17} />
                  <div>
                    <strong>Some requirements couldn’t be checked</strong>
                    <p>
                      We couldn’t verify every required mod for this
                      installation. Check whether another download is needed
                      before continuing.
                    </p>
                    {plan.unavailableDependencies!.map(
                      (dependency, index) =>
                        dependency.issue && (
                          <p
                            key={`issue:${dependency.platform}:${dependency.projectId ?? ""}:${dependency.versionId ?? ""}:${index}`}
                          >
                            {dependency.issue}
                          </p>
                        ),
                    )}
                    {type !== "modpack" &&
                      Boolean(plan.bundledDependencies?.length) && (
                        <p>
                          The libraries marked Included are packaged in the
                          download, but we couldn’t match them to the missing
                          catalog entry.
                        </p>
                      )}
                    <p>
                      Choose Install anyway to{" "}
                      {type === "modpack"
                        ? "install this modpack"
                        : "install the files listed above"}
                      , or Cancel to check the mod author’s requirements first.
                    </p>
                    <details className="launchpad-dependency-details">
                      <summary>Technical details</summary>
                      <ul aria-label="Unavailable required dependencies">
                        {plan.unavailableDependencies!.map(
                          (dependency, index) => (
                            <li
                              key={`${dependency.platform}:${dependency.projectId ?? ""}:${dependency.versionId ?? ""}:${index}`}
                            >
                              {config.platforms.find(
                                (item) => item.id === dependency.platform,
                              )?.name ?? dependency.platform}
                              {dependency.projectId
                                ? ` project ${dependency.projectId}`
                                : ""}
                              {dependency.versionId
                                ? ` · version ${dependency.versionId}`
                                : ""}
                              {` · required by ${dependency.requiredBy}`}
                            </li>
                          ),
                        )}
                      </ul>
                    </details>
                  </div>
                </div>
              )}
              {type !== "modpack" && plan.files.length > 0 && (
                <p className="management-dialog-description">
                  Review {plan.files.length} file
                  {plan.files.length === 1 ? "" : "s"}
                  {plan.bundledDependencies?.length
                    ? ` and ${plan.bundledDependencies.length} included ${plan.bundledDependencies.length === 1 ? "library" : "libraries"}`
                    : ""}{" "}
                  before continuing.
                </p>
              )}
              {(type === "modpack" || plan.cleanInstall) && (
                <>
                  <div className="launchpad-inline-notice launchpad-clean-warning">
                    <AlertCircle size={17} />
                    <div>
                      <strong>
                        This replaces the server folder’s contents
                      </strong>
                      <p>
                        Existing files, including worlds, mods, plugins and
                        settings, will move to Recycle Bin for recovery. The
                        modpack and its required server software will be
                        installed into a clean folder.
                      </p>
                    </div>
                  </div>
                  <label className="launchpad-clean-confirm">
                    <input
                      type="checkbox"
                      checked={cleanAccepted}
                      disabled={Boolean(busy)}
                      onChange={(event) =>
                        setCleanAccepted(event.target.checked)
                      }
                    />
                    I understand this replaces all files in this server’s
                    folder.
                  </label>
                  {plan.hasExistingContent &&
                    (permissions === undefined ||
                      permissions.includes("backup.create")) && (
                      <label className="launchpad-clean-confirm">
                        <input
                          type="checkbox"
                          checked={backupFirst}
                          disabled={Boolean(busy)}
                          onChange={(event) =>
                            setBackupFirst(event.target.checked)
                          }
                        />
                        Create a backup first
                      </label>
                    )}
                </>
              )}
            </>
          )}
          {(plan ? installBlock : reviewBlock) && (
            <p className="management-form-error" role="alert">
              {plan ? installBlock : reviewBlock}
            </p>
          )}
          {dialogError && (
            <p className="management-form-error" role="alert">
              <AlertCircle size={16} />
              {dialogError}
            </p>
          )}
          <div className="management-dialog-actions">
            <button
              type="button"
              className="btn"
              disabled={busy === "install"}
              onClick={closeSelection}
            >
              Cancel
            </button>
            {plan ? (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    if (selection?.bulk) {
                      closeSelection();
                      return;
                    }
                    setPlan(null);
                    setCleanAccepted(false);
                    setDialogError("");
                  }}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={
                    Boolean(busy) ||
                    !canInstall ||
                    (type !== "modpack" && plan.files.length === 0) ||
                    ((type === "modpack" || plan.cleanInstall) &&
                      !cleanAccepted)
                  }
                  onClick={() => void install()}
                >
                  {busy === "install" ? (
                    <LoaderCircle size={15} className="spin" />
                  ) : (
                    <Download size={15} />
                  )}
                  {busy === "install"
                    ? "Starting installation..."
                    : type !== "modpack" && plan.files.length === 0
                      ? "Already up to date"
                      : plan.unavailableDependencies?.length
                        ? "Install anyway"
                        : "Confirm installation"}
                </button>
              </>
            ) : (
              <button
                type="submit"
                className="btn primary"
                disabled={
                  Boolean(busy) ||
                  Boolean(reviewBlock) ||
                  !targetVersion.trim() ||
                  (needsLoader && !targetLoader) ||
                  (!selection?.bulk &&
                    (!selectedVersion?.downloadable || versionsLoading))
                }
              >
                {busy === "preview" ? (
                  <LoaderCircle size={15} className="spin" />
                ) : (
                  <ArrowRight size={15} />
                )}
                {busy === "preview"
                  ? "Preparing review..."
                  : selection?.bulk
                    ? "Review updates"
                    : "Review installation"}
              </button>
            )}
          </div>
        </form>
      </dialog>
      <dialog
        className="modal management-dialog launchpad-dialog launchpad-removal-dialog"
        ref={removalDialog}
        aria-labelledby="launchpad-removal-title"
        onCancel={(event) => {
          event.preventDefault();
          closeRemoval();
        }}
      >
        <div className="management-dialog-heading">
          <span className="management-icon">
            <Trash2 size={22} />
          </span>
          <button
            type="button"
            className="btn icon"
            aria-label={`Close ${contentName} removal`}
            disabled={busy === "remove"}
            onClick={closeRemoval}
          >
            <X size={18} />
          </button>
        </div>
        <h2 id="launchpad-removal-title">
          {removalPlan?.blocked
            ? removalPlan.dependents.length
              ? "Mod removal blocked"
              : "Dependency check incomplete"
            : removalCount > 1
              ? `Remove ${pluralName(removalCount)}`
              : `Remove ${contentName}`}
        </h2>
        {removalCount === 1 && (
          <p className="management-dialog-description">
            <strong>
              {removalPlan?.title ||
                removal?.items[0].title ||
                removal?.items[0].name}
            </strong>
          </p>
        )}
        {busy === "removal-preview" && (
          <p className="management-dialog-description" role="status">
            {type === "mod"
              ? "Checking installed dependencies…"
              : "Checking the installed file…"}
          </p>
        )}
        {removalPlan && (
          <>
            <ul className="launchpad-review-files" aria-label="Files to remove">
              {removalPlan.files.map((file) => (
                <li key={file.path}>
                  <span>{file.path}</span>
                  <span>{formatBytes(file.size)}</span>
                </li>
              ))}
            </ul>
            {removalPlan.dependents.length > 0 && (
              <div className="launchpad-removal-dependencies">
                <p>
                  {removalCount > 1
                    ? "These mods still need something you selected. Select them too, or keep the mods they need:"
                    : "Remove these dependent mods first:"}
                </p>
                <ul
                  aria-label={
                    removalCount > 1
                      ? "Mods requiring the selected mods"
                      : "Mods requiring this mod"
                  }
                  tabIndex={0}
                >
                  {removalPlan.dependents.map((item) => (
                    <li key={item.path}>
                      <strong>{item.title}</strong>
                      <span>{item.path}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {removalPlan.warnings.length > 0 && (
              <div className="launchpad-inline-notice">
                <AlertCircle size={18} />
                <div>
                  <strong>Some dependencies could not be checked</strong>
                  <p>
                    Dependency information could not be read from{" "}
                    {removalPlan.warnings.length} installed{" "}
                    {removalPlan.warnings.length === 1 ? "file" : "files"}.
                    Their requirements are still unknown.
                  </p>
                  <details className="launchpad-update-issues">
                    <summary>View affected files</summary>
                    <ul
                      aria-label="Files with unreadable dependencies"
                      tabIndex={0}
                    >
                      {removalPlan.warnings.map((warning, index) => (
                        <li key={`${index}:${warning}`}>{warning}</li>
                      ))}
                    </ul>
                  </details>
                </div>
              </div>
            )}
            {!removalPlan.blocked && (
              <p className="management-dialog-description">
                {removalPlan.files.length > 1
                  ? `These ${removalPlan.files.length} files will move to Recycle Bin, where you can restore them. Other files will stay installed.`
                  : "This file will move to Recycle Bin, where you can restore it. Other files will stay installed."}
              </p>
            )}
            {removalPlan.requiresAcknowledgement && !removalPlan.blocked && (
              <label className="launchpad-clean-confirm">
                <input
                  type="checkbox"
                  checked={removalAcknowledged}
                  onChange={(event) =>
                    setRemovalAcknowledged(event.target.checked)
                  }
                  disabled={Boolean(busy)}
                />
                {removalPlan.files.length > 1
                  ? "I understand that unreadable dependencies may require these files."
                  : "I understand that unreadable dependencies may require this file."}
              </label>
            )}
            {removalPlan.blocked && (
              <p className="management-dialog-description">
                Inspect or repair the listed files in{" "}
                <a href="#files" onClick={closeRemoval}>
                  File Manager
                </a>
                , then review removal again.
              </p>
            )}
          </>
        )}
        {removalPlan && (reviewBlock || fileChangeBlock) && (
          <p className="management-form-error" role="alert">
            {reviewBlock || fileChangeBlock}
          </p>
        )}
        {removalPlan &&
          !removalPlan.blocked &&
          status === "running" &&
          !fileChangeBlock && (
            <p className="management-dialog-description">
              Restart the server to load your changes.
            </p>
          )}
        {removalError && (
          <p className="management-form-error" role="alert">
            {removalError}
          </p>
        )}
        <div className="management-dialog-actions">
          <button
            type="button"
            className="btn"
            disabled={busy === "remove"}
            onClick={closeRemoval}
          >
            {removalPlan?.blocked ? "Close" : "Cancel"}
          </button>
          {removalPlan && !removalPlan.blocked ? (
            <button
              type="button"
              className="btn danger"
              disabled={
                Boolean(busy) ||
                !canInstall ||
                !removalPlan.planId ||
                Boolean(
                  removalPlan.requiresAcknowledgement && !removalAcknowledged,
                )
              }
              onClick={() => void removeMod()}
            >
              {busy === "remove" ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <Trash2 size={15} />
              )}
              {busy === "remove"
                ? "Removing…"
                : removalPlan.files.length > 1
                  ? `Remove ${pluralName(removalPlan.files.length)}`
                  : `Remove ${contentName}`}
            </button>
          ) : removalPlan?.blocked &&
            removal?.chosen &&
            dependentsToAdd.length > 0 &&
            removalCount + dependentsToAdd.length <= maxBulkRemovals ? (
            <button
              type="button"
              className="btn"
              disabled={Boolean(busy) || !canReviewRemoval}
              onClick={() => {
                setChosen((paths) => {
                  for (const item of dependentsToAdd) paths.add(item.path);
                });
                void reviewRemoval(
                  [...removal.items, ...dependentsToAdd],
                  true,
                );
              }}
            >
              Select them too
            </button>
          ) : removalError && removal ? (
            <button
              type="button"
              className="btn"
              disabled={Boolean(busy) || !canReviewRemoval}
              onClick={() => void reviewRemoval(removal.items, removal.chosen)}
            >
              Try again
            </button>
          ) : null}
        </div>
      </dialog>
      <dialog
        className="modal management-dialog launchpad-dialog"
        ref={settingsDialog}
        aria-labelledby="launchpad-settings-title"
        onCancel={(event) => {
          event.preventDefault();
          if (!busy) {
            setSettingsOpen(false);
            setApiKey("");
          }
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (apiKey.trim()) void saveKey(apiKey);
          }}
        >
          <div className="management-dialog-heading">
            <span className="management-icon">
              <KeyRound size={22} />
            </span>
            <button
              type="button"
              className="btn icon"
              aria-label="Close platform settings"
              disabled={Boolean(busy)}
              onClick={() => {
                setSettingsOpen(false);
                setApiKey("");
              }}
            >
              <X size={18} />
            </button>
          </div>
          <h2 id="launchpad-settings-title">Platform settings</h2>
          <p className="management-dialog-description">
            CurseForge requires an API key. It is stored privately on the
            computer running this panel.
          </p>
          <div className="form-field">
            <label htmlFor="launchpad-api-key">CurseForge API key</label>
            <input
              id="launchpad-api-key"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={apiKey}
              disabled={Boolean(busy)}
              placeholder={
                keySource?.keyConfigured
                  ? "Enter a replacement key"
                  : "Enter your API key"
              }
              onChange={(event) => setApiKey(event.target.value)}
            />
            <small>
              {keySource?.keyConfigured
                ? "An API key is configured. Its value is never sent back to the browser."
                : "No API key is configured."}
            </small>
          </div>
          {settingsError && (
            <p role="alert" className="management-form-error">
              {settingsError}
            </p>
          )}
          <div className="management-dialog-actions">
            <button
              type="button"
              className="btn"
              disabled={Boolean(busy)}
              onClick={() => {
                setSettingsOpen(false);
                setApiKey("");
              }}
            >
              Cancel
            </button>
            {keySource?.keyConfigured && (
              <button
                type="button"
                className="btn"
                disabled={Boolean(busy)}
                onClick={() => void saveKey("")}
              >
                Remove saved key
              </button>
            )}
            <button
              type="submit"
              className="btn primary"
              disabled={Boolean(busy) || !apiKey.trim()}
            >
              {busy === "settings" ? "Saving..." : "Save API key"}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

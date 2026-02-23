import { constants as fsConstants } from "node:fs";
import { access, appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import pLimit from "p-limit";
import { ARCHIVE_ROOT_DIRNAME, SCRATCH_PROJECT_ID_MAX, SCRATCH_PROJECT_ID_MIN } from "./constants.ts";
import { getExistingRemoteAssetNames, remoteSnapshotExists } from "./huggingface.ts";
import {
  downloadAssetContent,
  extractAssetFilenames,
  fetchBinary,
  fetchProjectInfo,
  ScratchApiError,
  fetchProjectJson,
  fetchUserProjectIds,
  maybeGetThumbnailExtension,
  toSnapshotDirName,
} from "./scratch.ts";
import type {
  MakeProjectListFromUsersOptions,
  ScrapeOptions,
  UnknownObject,
  UploadOptions,
} from "./types.ts";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

const SPINNER_FRAMES = ["|", "/", "-", "\\"];
const EVENT_HISTORY_LIMIT = 8;

type ScrapeResultKind = "archived" | "recorded_not_found" | "skipped";

interface ScrapeResult {
  kind: ScrapeResultKind;
  projectId: number;
  detail: string;
  warnings: string[];
}

interface ScrapeExecutionResult {
  result: ScrapeResult;
  addedAssetNames: string[];
}

interface ScrapeWorkerData {
  command: "scrapeProject";
  projectId: number;
  options: ScrapeOptions;
  remoteAssetNames: string[];
}

interface ScrapeWorkerSuccess {
  type: "success";
  projectId: number;
  durationMs: number;
  result: ScrapeResult;
  addedAssetNames: string[];
}

interface ScrapeWorkerFailure {
  type: "failure";
  projectId: number;
  durationMs: number;
  errorMessage: string;
}

type ScrapeWorkerMessage = ScrapeWorkerSuccess | ScrapeWorkerFailure;

interface DashboardStats {
  attempted: number;
  archived: number;
  recordedNotFound: number;
  skipped: number;
  failed: number;
  warnings: number;
  processing: number;
}

interface DashboardInit {
  modeLabel: string;
  preArchivedCount: number;
  candidatePool: number | null;
}

function paint(text: string, ...styles: string[]): string {
  return `${styles.join("")}${text}${ANSI.reset}`;
}

function formatDuration(totalMs: number): string {
  const totalSeconds = Math.floor(totalMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function nowTimeString(): string {
  const date = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function randomIntInclusive(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pickRandomFromList(values: number[]): { value: number; index: number } {
  const index = randomIntInclusive(0, values.length - 1);
  const value = values[index];
  if (value === undefined) {
    throw new Error("Failed to pick a random project ID from candidate list");
  }
  return { value, index };
}

function pickRandomUnseenProjectId(seen: Set<number>): number | null {
  const totalRange = SCRATCH_PROJECT_ID_MAX - SCRATCH_PROJECT_ID_MIN + 1;
  if (seen.size >= totalRange) {
    return null;
  }

  for (let i = 0; i < 10_000; i += 1) {
    const candidate = randomIntInclusive(SCRATCH_PROJECT_ID_MIN, SCRATCH_PROJECT_ID_MAX);
    if (!seen.has(candidate)) {
      return candidate;
    }
  }

  return null;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function addRemoteAssetName(
  remoteAssetNames: Set<string>,
  addedAssetNames: string[],
  assetName: string,
): void {
  if (remoteAssetNames.has(assetName)) {
    return;
  }
  remoteAssetNames.add(assetName);
  addedAssetNames.push(assetName);
}

function parseWorkerData(raw: unknown): ScrapeWorkerData {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid worker data");
  }

  const value = raw as Partial<ScrapeWorkerData>;
  if (value.command !== "scrapeProject") {
    throw new Error("Unknown worker command");
  }
  if (typeof value.projectId !== "number" || !Number.isInteger(value.projectId)) {
    throw new Error("Invalid worker projectId");
  }
  if (!value.options || typeof value.options !== "object") {
    throw new Error("Invalid worker options");
  }
  if (!Array.isArray(value.remoteAssetNames)) {
    throw new Error("Invalid worker remote asset name list");
  }

  return {
    command: "scrapeProject",
    projectId: value.projectId,
    options: value.options as ScrapeOptions,
    remoteAssetNames: value.remoteAssetNames,
  };
}

async function writeMetadata(path: string, metadata: UnknownObject): Promise<void> {
  await Bun.write(path, `${JSON.stringify(metadata, null, 2)}\n`);
}

function resolveArchiveRoot(outDir: string): string {
  const normalizedOutDir = outDir.trim() ? outDir : ".";
  if (basename(normalizedOutDir) === ARCHIVE_ROOT_DIRNAME) {
    return normalizedOutDir;
  }
  return join(normalizedOutDir, ARCHIVE_ROOT_DIRNAME);
}

function getProjectsRoot(outDir: string): string {
  return join(resolveArchiveRoot(outDir), "projects");
}

function getAssetsRoot(outDir: string): string {
  return join(resolveArchiveRoot(outDir), "assets");
}

async function loadLocalArchivedProjectIds(outDir: string): Promise<Set<number>> {
  const projectRoot = getProjectsRoot(outDir);
  const projectIds = new Set<number>();

  try {
    const entries = await readdir(projectRoot, { withFileTypes: true, encoding: "utf8" });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) {
        continue;
      }
      const projectId = Number(entry.name);
      if (Number.isSafeInteger(projectId)) {
        projectIds.add(projectId);
      }
    }
  } catch (error: unknown) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === "ENOENT") {
      return projectIds;
    }
    throw error;
  }

  return projectIds;
}

function parseProjectIdFromFile(value: string, lineNumber: number, filePath: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`Invalid project ID at ${filePath}:${lineNumber} -> ${value}`);
  }
  const projectId = Number(value);
  if (
    !Number.isSafeInteger(projectId) ||
    projectId < SCRATCH_PROJECT_ID_MIN ||
    projectId > SCRATCH_PROJECT_ID_MAX
  ) {
    throw new Error(`Project ID out of range at ${filePath}:${lineNumber} -> ${value}`);
  }
  return projectId;
}

async function readProjectIdsFromFile(filePath: string): Promise<number[]> {
  const raw = await readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const ids: number[] = [];
  const seen = new Set<number>();

  for (const [index, line] of lines.entries()) {
    const value = line.trim();
    if (!value) {
      continue;
    }

    const projectId = parseProjectIdFromFile(value, index + 1, filePath);
    if (seen.has(projectId)) {
      continue;
    }
    seen.add(projectId);
    ids.push(projectId);
  }

  if (ids.length === 0) {
    throw new Error(`No project IDs found in ${filePath}`);
  }

  return ids;
}

function normalizeUsername(value: string, lineNumber: number, filePath: string): string {
  const username = value.trim();
  if (!username) {
    throw new Error(`Invalid username at ${filePath}:${lineNumber} -> ${value}`);
  }
  return username;
}

function parseUsersFromText(raw: string, filePath: string): string[] {
  const lines = raw.split(/\r?\n/);
  const names: string[] = [];
  const seen = new Set<string>();

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    const username = normalizeUsername(trimmed, index + 1, filePath);
    if (seen.has(username)) {
      continue;
    }
    seen.add(username);
    names.push(username);
  }

  if (names.length === 0) {
    throw new Error(`No usernames found in ${filePath}`);
  }
  return names;
}

function parseUsersFromJson(raw: string, filePath: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`Failed to parse users JSON file: ${filePath}`);
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid users JSON format: expected string[] in ${filePath}`);
  }

  const names: string[] = [];
  const seen = new Set<string>();
  for (const [index, item] of parsed.entries()) {
    if (typeof item !== "string") {
      throw new Error(`Invalid username entry at ${filePath}:${index + 1}, expected string`);
    }
    const username = normalizeUsername(item, index + 1, filePath);
    if (seen.has(username)) {
      continue;
    }
    seen.add(username);
    names.push(username);
  }

  if (names.length === 0) {
    throw new Error(`No usernames found in ${filePath}`);
  }
  return names;
}

async function readUserListFromFile(filePath: string): Promise<string[]> {
  const raw = await readFile(filePath, "utf8");
  const trimmed = raw.trim();
  if (filePath.toLowerCase().endsWith(".json")) {
    return parseUsersFromJson(raw, filePath);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseUsersFromJson(raw, filePath);
  }
  return parseUsersFromText(raw, filePath);
}

class ScrapeDashboard {
  private readonly isTty = Boolean(process.stdout.isTTY);
  private readonly startAt = Date.now();
  private readonly stats: DashboardStats = {
    attempted: 0,
    archived: 0,
    recordedNotFound: 0,
    skipped: 0,
    failed: 0,
    warnings: 0,
    processing: 0,
  };
  private readonly recentEvents: string[] = [];

  private readonly modeLabel: string;
  private readonly preArchivedCount: number;
  private readonly candidatePool: number | null;

  private spinnerIndex = 0;
  private renderTimer: ReturnType<typeof setInterval> | null = null;
  private currentProjectId: number | null = null;
  private stopRequested = false;

  constructor(init: DashboardInit) {
    this.modeLabel = init.modeLabel;
    this.preArchivedCount = init.preArchivedCount;
    this.candidatePool = init.candidatePool;
  }

  start(): void {
    if (!this.isTty) {
      console.log(`[run] mode=${this.modeLabel}`);
      return;
    }

    process.stdout.write("\x1b[?25l");
    this.render();
    this.renderTimer = setInterval(() => this.render(), 120);
  }

  startProject(projectId: number): void {
    this.currentProjectId = projectId;
    this.stats.processing += 1;
  }

  requestStop(): void {
    this.stopRequested = true;
    this.pushEvent(
      `${paint(`[${nowTimeString()}]`, ANSI.dim)} ${paint("[STOP]", ANSI.bold, ANSI.yellow)} Ctrl+C received. Finishing current project...`,
    );

    if (!this.isTty) {
      console.log("[stop] Ctrl+C received. Finishing current project...");
    }
  }

  noteInfo(message: string): void {
    const line = `${paint(`[${nowTimeString()}]`, ANSI.dim)} ${paint("[INFO]", ANSI.bold, ANSI.cyan)} ${message}`;
    this.pushEvent(line);
    if (!this.isTty) {
      console.log(`[info] ${message}`);
    }
  }

  noteResult(result: ScrapeResult, durationMs: number): void {
    this.stats.attempted += 1;
    this.stats.warnings += result.warnings.length;
    this.stats.processing = Math.max(this.stats.processing - 1, 0);

    let label = "[OK]";
    let labelStyle = [ANSI.bold, ANSI.green];
    if (result.kind === "skipped") {
      this.stats.skipped += 1;
      label = "[SKIP]";
      labelStyle = [ANSI.bold, ANSI.yellow];
    } else if (result.kind === "recorded_not_found") {
      this.stats.recordedNotFound += 1;
      label = "[404]";
      labelStyle = [ANSI.bold, ANSI.magenta];
    } else {
      this.stats.archived += 1;
    }

    const eventLine =
      `${paint(`[${nowTimeString()}]`, ANSI.dim)} ${paint(label, ...labelStyle)} #${result.projectId} ${result.detail} ` +
      paint(`(${(durationMs / 1000).toFixed(1)}s)`, ANSI.gray);
    this.pushEvent(eventLine);

    for (const warning of result.warnings) {
      this.pushEvent(
        `${paint(`[${nowTimeString()}]`, ANSI.dim)} ${paint("[WARN]", ANSI.bold, ANSI.yellow)} #${result.projectId} ${warning}`,
      );
    }

    if (!this.isTty) {
      const status = result.kind === "skipped" ? "skip" : result.kind === "recorded_not_found" ? "404" : "ok";
      console.log(`[${status}] project ${result.projectId}: ${result.detail}`);
      for (const warning of result.warnings) {
        console.warn(`[warn] project ${result.projectId}: ${warning}`);
      }
    }
  }

  noteFailure(projectId: number, errorMessage: string, durationMs: number): void {
    this.stats.attempted += 1;
    this.stats.failed += 1;
    this.stats.processing = Math.max(this.stats.processing - 1, 0);
    this.pushEvent(
      `${paint(`[${nowTimeString()}]`, ANSI.dim)} ${paint("[ERR]", ANSI.bold, ANSI.red)} #${projectId} ${errorMessage} ${paint(`(${(durationMs / 1000).toFixed(1)}s)`, ANSI.gray)}`,
    );

    if (!this.isTty) {
      console.error(`[error] project ${projectId}: ${errorMessage}`);
    }
  }

  finish(interrupted: boolean): void {
    if (this.renderTimer) {
      clearInterval(this.renderTimer);
      this.renderTimer = null;
    }

    if (this.isTty) {
      this.render(true);
      process.stdout.write("\x1b[?25h");
      return;
    }

    const status = interrupted ? "interrupted" : "completed";
    console.log(
      `[done] ${status}: attempted=${this.stats.attempted}, archived=${this.stats.archived}, recorded_404=${this.stats.recordedNotFound}, skipped=${this.stats.skipped}, failed=${this.stats.failed}, warnings=${this.stats.warnings}, processing=${this.stats.processing}`,
    );
  }

  private pushEvent(line: string): void {
    this.recentEvents.unshift(line);
    if (this.recentEvents.length > EVENT_HISTORY_LIMIT) {
      this.recentEvents.pop();
    }
  }

  private render(final = false): void {
    if (!this.isTty) {
      return;
    }

    const elapsedMs = Date.now() - this.startAt;
    const elapsedMinutes = Math.max(elapsedMs / 60_000, 1 / 60_000);
    const ratePerMinute = this.stats.attempted / elapsedMinutes;
    const spinner = final ? "*" : SPINNER_FRAMES[this.spinnerIndex % SPINNER_FRAMES.length];
    this.spinnerIndex += 1;

    const runState = this.stopRequested
      ? paint("STOPPING", ANSI.bold, ANSI.yellow)
      : paint("RUNNING", ANSI.bold, ANSI.green);

    const lines: string[] = [];
    lines.push(`${paint("Scratch Archive Runner", ANSI.bold, ANSI.cyan)} ${runState} ${paint(`[${spinner}]`, ANSI.blue)}`);
    lines.push(`${paint("Mode", ANSI.bold)}: ${this.modeLabel}`);
    lines.push(
      `${paint("Current", ANSI.bold)}: ${this.currentProjectId ?? "-"}  ${paint("Elapsed", ANSI.bold)}: ${formatDuration(elapsedMs)}  ${paint("Rate", ANSI.bold)}: ${ratePerMinute.toFixed(2)}/min`,
    );
    lines.push(
      `${paint("Stats", ANSI.bold)}: ${paint(String(this.stats.archived), ANSI.green)} archived, ${paint(String(this.stats.recordedNotFound), ANSI.magenta)} recorded404, ${paint(String(this.stats.skipped), ANSI.yellow)} skipped, ${paint(String(this.stats.failed), ANSI.red)} failed, ${paint(String(this.stats.warnings), ANSI.cyan)} warnings, ${paint(String(this.stats.processing), ANSI.blue)} processing`,
    );

    const poolLabel = this.candidatePool === null ? "random" : String(this.candidatePool);
    lines.push(
      `${paint("Attempted", ANSI.bold)}: ${this.stats.attempted}  ${paint("Pre-archived", ANSI.bold)}: ${this.preArchivedCount}  ${paint("Pool", ANSI.bold)}: ${poolLabel}`,
    );

    lines.push("");
    lines.push(paint("Recent Events", ANSI.bold, ANSI.cyan));

    if (this.recentEvents.length === 0) {
      lines.push(`${paint("[--:--:--]", ANSI.dim)} waiting for first project...`);
    } else {
      lines.push(...this.recentEvents);
    }

    process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
  }
}

async function scrapeProject(
  options: ScrapeOptions,
  projectId: number,
  remoteAssetNames: Set<string>,
): Promise<ScrapeExecutionResult> {
  const warnings: string[] = [];
  const addedAssetNames: string[] = [];
  const scrapedAt = new Date().toISOString();
  const infoResult = await fetchProjectInfo(projectId);

  if (infoResult.status === 404) {
    const notFoundSnapshot = toSnapshotDirName(scrapedAt);
    const notFoundDir = join(getProjectsRoot(options.outDir), String(projectId), notFoundSnapshot);
    await mkdir(notFoundDir, { recursive: true });
    await writeMetadata(join(notFoundDir, "metadata.json"), {
      scrapedAt,
      notFound: true,
    });

    return {
      result: {
        kind: "recorded_not_found",
        projectId,
        detail: `recorded metadata-only snapshot (${notFoundSnapshot})`,
        warnings,
      },
      addedAssetNames,
    };
  }

  if (!infoResult.info) {
    throw new Error(`Failed to fetch info.json: HTTP ${infoResult.status}`);
  }

  const modified = infoResult.info.history?.modified;
  if (typeof modified !== "string" || !modified) {
    throw new Error("info.json is missing history.modified");
  }
  const snapshotDir = toSnapshotDirName(modified);

  if (options.skipExisting) {
    const exists = await remoteSnapshotExists(options.dataset, projectId, snapshotDir);
    if (exists) {
      return {
        result: {
          kind: "skipped",
          projectId,
          detail: `remote snapshot already exists (${snapshotDir})`,
          warnings,
        },
        addedAssetNames,
      };
    }
  }

  const snapshotBaseDir = join(getProjectsRoot(options.outDir), String(projectId), snapshotDir);
  await mkdir(snapshotBaseDir, { recursive: true });
  await Bun.write(join(snapshotBaseDir, "info.json"), infoResult.text);
  await writeMetadata(join(snapshotBaseDir, "metadata.json"), { scrapedAt });

  const projectToken =
    typeof infoResult.info.project_token === "string" ? infoResult.info.project_token : undefined;
  const { text: projectJsonText, project } = await fetchProjectJson(projectId, projectToken);
  await Bun.write(join(snapshotBaseDir, "project.json"), projectJsonText);

  const imageUrl = typeof infoResult.info.image === "string" ? infoResult.info.image : null;
  if (imageUrl) {
    const extension = maybeGetThumbnailExtension(imageUrl);
    if (extension) {
      const thumbnail = await fetchBinary(imageUrl);
      if (thumbnail) {
        await Bun.write(join(snapshotBaseDir, `thumbnail.${extension}`), thumbnail);
      } else {
        warnings.push(`failed to download thumbnail (${imageUrl})`);
      }
    } else {
      warnings.push(`thumbnail extension not found in ${imageUrl}`);
    }
  }

  const localAssetDir = getAssetsRoot(options.outDir);
  await mkdir(localAssetDir, { recursive: true });

  let downloadedAssets = 0;
  let reusedAssets = 0;
  let failedAssets = 0;

  const assetNames = extractAssetFilenames(project);
  for (const assetName of assetNames) {
    if (options.skipExisting && remoteAssetNames.has(assetName)) {
      reusedAssets += 1;
      continue;
    }

    const outputPath = join(localAssetDir, assetName);
    if (await pathExists(outputPath)) {
      addRemoteAssetName(remoteAssetNames, addedAssetNames, assetName);
      reusedAssets += 1;
      continue;
    }

    const assetBody = await downloadAssetContent(assetName);
    if (!assetBody) {
      failedAssets += 1;
      warnings.push(`failed to download asset ${assetName}`);
      continue;
    }

    await Bun.write(outputPath, assetBody);
    addRemoteAssetName(remoteAssetNames, addedAssetNames, assetName);
    downloadedAssets += 1;
  }

  return {
    result: {
      kind: "archived",
      projectId,
      detail: `snapshot ${snapshotDir} | assets +${downloadedAssets}, reused ${reusedAssets}, failed ${failedAssets}`,
      warnings,
    },
    addedAssetNames,
  };
}

async function runScrapeProjectInWorker(
  projectId: number,
  options: ScrapeOptions,
  remoteAssetNames: Set<string>,
  dashboard: ScrapeDashboard,
): Promise<void> {
  dashboard.startProject(projectId);
  const startedAt = Date.now();

  return new Promise<void>((resolve) => {
    const safeProjectId = projectId;
    let worker: Worker;

    try {
      worker = new Worker(new URL(import.meta.url), {
        workerData: {
          command: "scrapeProject",
          projectId: safeProjectId,
          options,
          remoteAssetNames: [...remoteAssetNames],
        } satisfies ScrapeWorkerData,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      dashboard.noteFailure(safeProjectId, `failed to create worker: ${message}`, Date.now() - startedAt);
      resolve();
      return;
    }

    let resolved = false;

    const finalize = (): void => {
      if (resolved) {
        return;
      }
      resolved = true;
      resolve();
    };

    worker.on("message", (rawMessage: unknown) => {
      if (!rawMessage || typeof rawMessage !== "object" || !("type" in rawMessage)) {
        dashboard.noteFailure(safeProjectId, "worker sent invalid message", Date.now() - startedAt);
        finalize();
        return;
      }

      const message = rawMessage as ScrapeWorkerMessage;
      const durationMs = message.durationMs ?? Date.now() - startedAt;
      if (message.type === "success") {
        for (const assetName of message.addedAssetNames) {
          remoteAssetNames.add(assetName);
        }
        dashboard.noteResult(message.result, durationMs);
      } else if (message.type === "failure") {
        dashboard.noteFailure(safeProjectId, message.errorMessage, durationMs);
      } else {
        dashboard.noteFailure(safeProjectId, "worker sent unknown message", Date.now() - startedAt);
      }
      finalize();
    });

    worker.on("error", (error: Error) => {
      dashboard.noteFailure(safeProjectId, error.message, Date.now() - startedAt);
      finalize();
    });

    worker.on("exit", (exitCode: number) => {
      if (resolved) {
        return;
      }
      if (exitCode !== 0) {
        dashboard.noteFailure(safeProjectId, `worker exited with code ${exitCode}`, Date.now() - startedAt);
      } else {
        dashboard.noteFailure(safeProjectId, "worker exited without sending a result", Date.now() - startedAt);
      }
      finalize();
    });
  });
}

export async function runScrape(options: ScrapeOptions): Promise<void> {
  const remoteAssetNames = options.skipExisting
    ? await getExistingRemoteAssetNames(options.dataset, options.cacheDir)
    : new Set<string>();

  const localArchivedIds = await loadLocalArchivedProjectIds(options.outDir);
  let fileCandidates: number[] | null = null;
  let loadedFromFileCount: number | null = null;

  if (options.projectFilesPath) {
    const loaded = await readProjectIdsFromFile(options.projectFilesPath);
    loadedFromFileCount = loaded.length;
    fileCandidates = loaded.filter((projectId) => !localArchivedIds.has(projectId));
  }

  const dashboard = new ScrapeDashboard({
    modeLabel: options.projectFilesPath
      ? `project-file (${options.projectFilesPath})`
      : `full-random (${SCRATCH_PROJECT_ID_MIN}-${SCRATCH_PROJECT_ID_MAX})`,
    preArchivedCount: localArchivedIds.size,
    candidatePool: fileCandidates ? fileCandidates.length : null,
  });

  let stopRequested = false;
  let interruptCount = 0;
  const onSigint = (): void => {
    interruptCount += 1;
    if (interruptCount === 1) {
      stopRequested = true;
      dashboard.requestStop();
      return;
    }
    dashboard.noteInfo("Second Ctrl+C received. Exiting immediately.");
    dashboard.finish(true);
    process.exit(130);
  };

  process.on("SIGINT", onSigint);
  dashboard.start();

  try {
    if (options.projectFilesPath) {
      dashboard.noteInfo(
        `Loaded ${loadedFromFileCount ?? 0} IDs from ${options.projectFilesPath}; ${fileCandidates?.length ?? 0} are not archived locally.`,
      );
    }

    if (fileCandidates && fileCandidates.length === 0) {
      dashboard.noteInfo("No remaining project IDs in file. Nothing to do.");
      return;
    }

    const inFlightProjects = new Set<Promise<void>>();

    const launchProject = (projectId: number): void => {
      const task = runScrapeProjectInWorker(projectId, options, remoteAssetNames, dashboard);
      inFlightProjects.add(task);
      task.finally(() => {
        inFlightProjects.delete(task);
      });
    };

    const getNextProjectId = (): number | null => {
      if (fileCandidates) {
        if (fileCandidates.length === 0) {
          return null;
        }

        const { value, index } = pickRandomFromList(fileCandidates);
        fileCandidates.splice(index, 1);
        localArchivedIds.add(value);
        return value;
      }

      const projectId = pickRandomUnseenProjectId(localArchivedIds);
      if (projectId === null) {
        return null;
      }

      localArchivedIds.add(projectId);
      return projectId;
    };

    while (!stopRequested) {
      const projectId = getNextProjectId();

      if (projectId === null) {
        if (!fileCandidates) {
          dashboard.noteInfo("No unprocessed project ID could be selected from random range.");
        }
        break;
      }

      launchProject(projectId);
      if (inFlightProjects.size >= options.concurrency) {
        await Promise.race(inFlightProjects);
      }
    }

    if (fileCandidates && !stopRequested && fileCandidates.length === 0) {
      dashboard.noteInfo("Project ID file has been fully consumed.");
    }

    if (inFlightProjects.size > 0) {
      await Promise.all(inFlightProjects);
    }
  } finally {
    process.off("SIGINT", onSigint);
    dashboard.finish(stopRequested);
  }
}

export async function runUpload(options: UploadOptions): Promise<void> {
  await Bun.$`hf upload-large-folder --repo-type dataset ${options.dataset} ${options.path}`;
}

export async function runMakeProjectListFromUsers(
  options: MakeProjectListFromUsersOptions,
): Promise<void> {
  const usernames = await readUserListFromFile(options.userListPath);
  const projectIds = new Set<number>();
  let skippedUsers = 0;
  const isTty = Boolean(process.stdout.isTTY);
  const startAt = Date.now();
  const spinnerFrames = ["◐", "◓", "◑", "◒"];
  let spinnerIndex = 0;
  const activeUsers = new Set<string>();
  let processedUsers = 0;
  let newlyAddedProjects = 0;
  const recentEvents: string[] = [];
  let renderTimer: ReturnType<typeof setInterval> | null = null;

  const pushEvent = (line: string): void => {
    recentEvents.unshift(line);
    if (recentEvents.length > EVENT_HISTORY_LIMIT) {
      recentEvents.pop();
    }
    if (!isTty) {
      console.log(line);
    }
  };

  const render = (): void => {
    if (!isTty) {
      return;
    }

    const elapsedMs = Date.now() - startAt;
    const elapsedSeconds = Math.floor(elapsedMs / 1000);
    const elapsedMinutes = Math.floor(elapsedSeconds / 60);
    const seconds = elapsedSeconds % 60;
    const spinner = spinnerFrames[spinnerIndex % spinnerFrames.length];
    spinnerIndex += 1;

    const lines: string[] = [];
    lines.push(
      `${paint("project list builder", ANSI.bold, ANSI.green)} ${paint("[RUNNING]", ANSI.bold, ANSI.cyan)} ${paint(`[${spinner}]`, ANSI.blue)}`,
    );
    lines.push(
      `${paint("Input", ANSI.bold)}: ${options.userListPath}  ${paint("Output", ANSI.bold)}: ${options.outputPath}`,
    );
    lines.push(
      `${paint("Users", ANSI.bold)}: ${processedUsers}/${usernames.length}  ${paint("Added", ANSI.bold)}: ${newlyAddedProjects}  ${paint("Skipped", ANSI.bold)}: ${skippedUsers}`,
    );
    lines.push(
      `${paint("Current", ANSI.bold)}: ${[...activeUsers].slice(0, 3).join(", ") || "-"}  ${paint("Elapsed", ANSI.bold)}: ${elapsedMinutes}m ${String(seconds).padStart(2, "0")}s`,
    );
    lines.push(
      `${paint("Parallel", ANSI.bold)}: ${activeUsers.size}/${options.concurrency}`,
    );
    lines.push("");
    lines.push(paint("Log", ANSI.bold, ANSI.magenta));
    if (recentEvents.length > 0) {
      lines.push(...recentEvents.slice(0, 4));
    } else {
      lines.push(`${paint("[idle]", ANSI.dim)} waiting`);
    }

    process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
  };

  const stopRender = (): void => {
    if (renderTimer) {
      clearInterval(renderTimer);
      renderTimer = null;
    }
  };

  const writeProjectIds = async (newProjectIds: Iterable<number>): Promise<number> => {
    const bufferLimit = 16_384;
    let count = 0;
    const lines: string[] = [];
    let bufferedLength = 0;

    for (const id of newProjectIds) {
      const line = `${id}\n`;
      lines.push(line);
      bufferedLength += line.length;
      count += 1;
      if (bufferedLength >= bufferLimit) {
        await appendFile(options.outputPath, lines.join(""), "utf8");
        lines.length = 0;
        bufferedLength = 0;
      }
    }

    if (lines.length > 0) {
      await appendFile(options.outputPath, lines.join(""), "utf8");
    }

    return count;
  };

  const writeUserProjects = async (username: string): Promise<void> => {
    const ids = await fetchUserProjectIds(username);
    const uniqueIds: number[] = [];

    for (const id of ids) {
      if (!projectIds.has(id)) {
        projectIds.add(id);
        uniqueIds.push(id);
      }
    }

    if (uniqueIds.length > 0) {
      const added = await writeProjectIds(uniqueIds);
      newlyAddedProjects += added;
      pushEvent(
        `${paint("[+]", ANSI.bold, ANSI.green)} ${username} ${paint(`[+${added}]`, ANSI.bold, ANSI.cyan)} new ids`,
      );
    } else {
      pushEvent(`${paint("[-]", ANSI.dim)} ${username}`);
    }
  };

  await writeFile(options.outputPath, "", "utf8");
  renderTimer = setInterval(() => {
    render();
  }, 80);

  if (isTty) {
    process.stdout.write("\x1b[?25l");
  }
  render();
  try {
    const limit = pLimit(options.concurrency);
    const tasks = usernames.map((username) =>
      limit(async () => {
        activeUsers.add(username);
        try {
          await writeUserProjects(username);
        } catch (error: unknown) {
          if (error instanceof ScratchApiError && error.status === 404) {
            skippedUsers += 1;
            pushEvent(`${paint("[WARN]", ANSI.bold, ANSI.yellow)} ${username} not found`);
            return;
          }
          throw error;
        } finally {
          activeUsers.delete(username);
          processedUsers += 1;
          if (isTty) {
            render();
          }
        }
      }),
    );
    await Promise.all(tasks);

    render();
  } finally {
    stopRender();
    if (isTty) {
      process.stdout.write("\x1b[2J\x1b[H");
      process.stdout.write("\x1b[?25h");
      const finalElapsedMs = Date.now() - startAt;
      const finalElapsedMinutes = Math.floor(finalElapsedMs / 60_000);
      const finalSeconds = Math.floor((finalElapsedMs % 60_000) / 1000);
      const summary =
        `${paint("[DONE]", ANSI.bold, ANSI.green)} users=${usernames.length} skipped=${skippedUsers} unique_projects=${newlyAddedProjects}`;
      console.log(`${summary} output=${options.outputPath}`);
      console.log(`elapsed: ${String(finalElapsedMinutes).padStart(2, "0")}:${String(finalSeconds).padStart(2, "0")}`);
    } else {
      console.log(
        `[done] users=${usernames.length}, skipped=${skippedUsers}, unique_projects=${newlyAddedProjects}, output=${options.outputPath}`,
      );
    }
  }
}

if (!isMainThread) {
  const startedAt = Date.now();

  void (async () => {
    const data = parseWorkerData(workerData);
    const remoteAssetNames = new Set(data.remoteAssetNames);
    const { result, addedAssetNames } = await scrapeProject(data.options, data.projectId, remoteAssetNames);
    const response: ScrapeWorkerSuccess = {
      type: "success",
      projectId: data.projectId,
      durationMs: Date.now() - startedAt,
      result,
      addedAssetNames,
    };
    parentPort?.postMessage(response);
  })().catch((error: unknown) => {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const data = workerData as Partial<ScrapeWorkerData>;
    const projectId = typeof data.projectId === "number" ? data.projectId : -1;
    const response: ScrapeWorkerFailure = {
      type: "failure",
      projectId,
      durationMs: Date.now() - startedAt,
      errorMessage,
    };
    parentPort?.postMessage(response);
  });
}

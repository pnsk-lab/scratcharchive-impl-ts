import {
  ARCHIVE_ROOT_DIRNAME,
  DEFAULT_CACHE_DIR,
  DEFAULT_DATASET,
  DEFAULT_CONCURRENCY,
  SCRATCH_PROJECT_ID_MAX,
  SCRATCH_PROJECT_ID_MIN,
} from "./constants.ts";
import type {
  CliOptions,
  MakeProjectListFromUsersOptions,
  ScrapeOptions,
  UploadOptions,
} from "./types.ts";

export function printUsage(): void {
  const usage = `
Usage:
  bun run src/index.ts scrape [--project-files <path>] [--out <dir>] [--dataset <repo>] [--skip-existing] [--cache-dir <dir>] [--concurrency <n>]
  bun run src/index.ts upload [--path <dir>] [--dataset <repo>]
  bun run src/index.ts make-project-list-from-users [--concurrency <n>] <users.txt|users.json> <projects.txt>

Examples:
  bun run src/index.ts scrape
  bun run src/index.ts scrape --project-files ids.txt --out . --skip-existing
  bun run src/index.ts upload --path ${ARCHIVE_ROOT_DIRNAME} --dataset pnsk-lab/scratch-archive
  bun run src/index.ts make-project-list-from-users users.txt projects.txt

Notes:
  scrape runs continuously until Ctrl+C.
  scrape writes archive data under <out>/${ARCHIVE_ROOT_DIRNAME}/ (projects/, assets/).
  With --project-files, project IDs are read from a newline-delimited text file and processed in random order.
  Without --project-files, project IDs are randomly selected from ${SCRATCH_PROJECT_ID_MIN}-${SCRATCH_PROJECT_ID_MAX}.
  make-project-list-from-users reads users and writes each shared project ID to one output file, one project ID per line.
  make-project-list-from-users concurrency defaults to 50.
  Default scrape concurrency is ${DEFAULT_CONCURRENCY}.
`;
  console.log(usage.trim());
}

function parseProjectId(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid project_id: ${raw}`);
  }

  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < SCRATCH_PROJECT_ID_MIN ||
    value > SCRATCH_PROJECT_ID_MAX
  ) {
    throw new Error(`Invalid project_id range: ${raw}`);
  }
  return value;
}

function requireOptionValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parsePositiveInteger(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid numeric value for ${flag}: ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid value for ${flag}: must be an integer >= 1`);
  }
  return value;
}

function parseScrapeOptions(args: string[]): ScrapeOptions {
  let outDir = ".";
  let dataset = DEFAULT_DATASET;
  let skipExisting = false;
  let recordNotFound = true;
  let cacheDir = DEFAULT_CACHE_DIR;
  let concurrency = DEFAULT_CONCURRENCY;
  let projectFilesPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--out") {
      outDir = requireOptionValue(args, i, "--out");
      i += 1;
      continue;
    }
    if (arg === "--dataset") {
      dataset = requireOptionValue(args, i, "--dataset");
      i += 1;
      continue;
    }
    if (arg === "--skip-existing") {
      skipExisting = true;
      continue;
    }
    if (arg === "--record-not-found") {
      recordNotFound = true;
      continue;
    }
    if (arg === "--cache-dir") {
      cacheDir = requireOptionValue(args, i, "--cache-dir");
      i += 1;
      continue;
    }
    if (arg === "--concurrency") {
      const raw = requireOptionValue(args, i, "--concurrency");
      concurrency = parsePositiveInteger(raw, "--concurrency");
      i += 1;
      continue;
    }
    if (arg.startsWith("--concurrency=")) {
      const value = arg.slice("--concurrency=".length).trim();
      if (!value) {
        throw new Error("Missing value for --concurrency");
      }
      concurrency = parsePositiveInteger(value, "--concurrency");
      continue;
    }
    if (arg === "--project-files") {
      projectFilesPath = requireOptionValue(args, i, "--project-files");
      i += 1;
      continue;
    }
    if (arg.startsWith("--project-files=")) {
      const value = arg.slice("--project-files=".length).trim();
      if (!value) {
        throw new Error("Missing value for --project-files");
      }
      projectFilesPath = value;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`Unknown option for scrape: ${arg}`);
    }
    // Disallow positional IDs so behavior is always continuous random mode.
    parseProjectId(arg);
    throw new Error(
      `Positional project_id is no longer supported: ${arg}. Use --project-files <path> or omit it for full random mode.`,
    );
  }

  return {
    command: "scrape",
    outDir,
    dataset,
    skipExisting,
    recordNotFound,
    cacheDir,
    concurrency,
    projectFilesPath,
  };
}

function parseUploadOptions(args: string[]): UploadOptions {
  let path = ARCHIVE_ROOT_DIRNAME;
  let dataset = DEFAULT_DATASET;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--path") {
      path = requireOptionValue(args, i, "--path");
      i += 1;
      continue;
    }
    if (arg === "--dataset") {
      dataset = requireOptionValue(args, i, "--dataset");
      i += 1;
      continue;
    }
    throw new Error(`Unknown option for upload: ${arg}`);
  }

  return {
    command: "upload",
    path,
    dataset,
  };
}

function parseMakeProjectListFromUsersOptions(args: string[]): MakeProjectListFromUsersOptions {
  const userListPathCandidates: string[] = [];
  const outputPathCandidates: string[] = [];
  let concurrency = 50;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }

    if (arg === "--concurrency") {
      concurrency = parsePositiveInteger(requireOptionValue(args, i, "--concurrency"), "--concurrency");
      i += 1;
      continue;
    }
    if (arg.startsWith("--concurrency=")) {
      const value = arg.slice("--concurrency=".length).trim();
      if (!value) {
        throw new Error("Missing value for --concurrency");
      }
      concurrency = parsePositiveInteger(value, "--concurrency");
      continue;
    }
    if (arg.startsWith("--")) {
      throw new Error(`Unknown option for make-project-list-from-users: ${arg}`);
    }
    if (outputPathCandidates.length > 0) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    if (userListPathCandidates.length === 0) {
      userListPathCandidates.push(arg);
      continue;
    }
    outputPathCandidates.push(arg);
  }

  const userListPath = userListPathCandidates[0];
  const outputPath = outputPathCandidates[0];
  if (!userListPath || !outputPath) {
    throw new Error(
      "Invalid arguments for make-project-list-from-users. Usage: make-project-list-from-users [--concurrency <n>] <users.txt|users.json> <projects.txt>",
    );
  }

  if (userListPathCandidates.length !== 1) {
    throw new Error("Invalid arguments for make-project-list-from-users. Usage: make-project-list-from-users [--concurrency <n>] <users.txt|users.json> <projects.txt>");
  }
  if (outputPathCandidates.length !== 1) {
    throw new Error("Invalid arguments for make-project-list-from-users. Usage: make-project-list-from-users [--concurrency <n>] <users.txt|users.json> <projects.txt>");
  }

  return {
    command: "make-project-list-from-users",
    userListPath,
    outputPath,
    concurrency,
  };
}

export function parseCli(argv: string[]): CliOptions | null {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help" || command === "help") {
    return null;
  }
  if (command === "scrape") {
    return parseScrapeOptions(rest);
  }
  if (command === "upload") {
    return parseUploadOptions(rest);
  }
  if (command === "make-project-list-from-users") {
    return parseMakeProjectListFromUsersOptions(rest);
  }
  throw new Error(`Unknown command: ${command}`);
}

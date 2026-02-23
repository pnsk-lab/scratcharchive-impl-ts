import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const ASSET_TREE_CACHE_TTL_MS = 5 * 60 * 1000;

interface AssetTreeCacheFile {
  dataset: string;
  fetchedAt: string;
  assets: string[];
}

let processAssetTreeCache:
  | {
      dataset: string;
      cachedAtMs: number;
      assets: Set<string>;
    }
  | null = null;

function sanitizeDatasetForFileName(dataset: string): string {
  return dataset.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function getAssetTreeCachePath(cacheDir: string, dataset: string): string {
  return join(cacheDir, `hf-assets-tree-${sanitizeDatasetForFileName(dataset)}.json`);
}

function getAssetTreeUrl(dataset: string): string {
  return `https://huggingface.co/api/datasets/${dataset}/tree/main/assets?expand=false`;
}

function getRawInfoUrl(dataset: string, projectId: number, snapshotDir: string): string {
  return `https://huggingface.co/datasets/${dataset}/raw/main/projects/${projectId}/${snapshotDir}/info.json`;
}

function cloneAssetSet(assets: Set<string>): Set<string> {
  return new Set<string>(assets);
}

function readProcessCache(dataset: string): Set<string> | null {
  if (!processAssetTreeCache) {
    return null;
  }
  if (processAssetTreeCache.dataset !== dataset) {
    return null;
  }
  const elapsed = Date.now() - processAssetTreeCache.cachedAtMs;
  if (elapsed > ASSET_TREE_CACHE_TTL_MS) {
    return null;
  }
  return cloneAssetSet(processAssetTreeCache.assets);
}

function writeProcessCache(dataset: string, assets: Set<string>): void {
  processAssetTreeCache = {
    dataset,
    cachedAtMs: Date.now(),
    assets: cloneAssetSet(assets),
  };
}

async function readDiskCache(cacheDir: string, dataset: string): Promise<Set<string> | null> {
  const cachePath = getAssetTreeCachePath(cacheDir, dataset);
  try {
    const raw = await readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as AssetTreeCacheFile;
    if (parsed.dataset !== dataset || !Array.isArray(parsed.assets)) {
      return null;
    }
    return new Set(parsed.assets.filter((value) => typeof value === "string"));
  } catch {
    return null;
  }
}

async function writeDiskCache(cacheDir: string, dataset: string, assets: Set<string>): Promise<void> {
  const cachePath = getAssetTreeCachePath(cacheDir, dataset);
  await mkdir(cacheDir, { recursive: true });
  const payload: AssetTreeCacheFile = {
    dataset,
    fetchedAt: new Date().toISOString(),
    assets: [...assets],
  };
  await Bun.write(cachePath, `${JSON.stringify(payload, null, 2)}\n`);
}

async function fetchRemoteAssetNames(dataset: string): Promise<Set<string> | null> {
  const response = await fetch(getAssetTreeUrl(dataset));
  if (!response.ok) {
    console.warn(`[warn] failed to fetch Hugging Face assets tree: HTTP ${response.status}`);
    return null;
  }

  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    console.warn("[warn] failed to parse Hugging Face assets tree JSON");
    return null;
  }

  if (!Array.isArray(payload)) {
    console.warn("[warn] unexpected Hugging Face assets tree response shape");
    return null;
  }

  const names = new Set<string>();
  for (const item of payload) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const path = (item as { path?: unknown }).path;
    if (typeof path !== "string") {
      continue;
    }
    const fileName = path.split("/").pop();
    if (fileName) {
      names.add(fileName);
    }
  }

  return names;
}

export async function getExistingRemoteAssetNames(dataset: string, cacheDir: string): Promise<Set<string>> {
  const processCache = readProcessCache(dataset);
  if (processCache) {
    console.log("[cache] reused process cache for Hugging Face assets tree");
    return processCache;
  }

  const diskCache = await readDiskCache(cacheDir, dataset);
  if (diskCache) {
    writeProcessCache(dataset, diskCache);
    console.log("[cache] reused disk cache for Hugging Face assets tree");
    return diskCache;
  }

  const fetched = await fetchRemoteAssetNames(dataset);
  if (!fetched) {
    return new Set();
  }

  writeProcessCache(dataset, fetched);
  await writeDiskCache(cacheDir, dataset, fetched);
  return fetched;
}

export async function remoteSnapshotExists(dataset: string, projectId: number, snapshotDir: string): Promise<boolean> {
  const response = await fetch(getRawInfoUrl(dataset, projectId, snapshotDir));
  if (response.status === 200) {
    return true;
  }
  if (response.status === 404) {
    return false;
  }
  console.warn(
    `[warn] failed to check remote snapshot for ${projectId}/${snapshotDir}: HTTP ${response.status}; treating as missing`,
  );
  return false;
}

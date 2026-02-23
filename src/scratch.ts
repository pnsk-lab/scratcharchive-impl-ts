import {
  SCRATCH_ASSET_API_BASE,
  SCRATCH_INFO_API_BASE,
  SCRATCH_PROJECT_API_BASE,
} from "./constants.ts";
import type { ScratchAssetEntry, ScratchProjectFile, ScratchProjectInfo } from "./types.ts";

export function toSnapshotDirName(iso8601: string): string {
  return iso8601.replaceAll(":", "-");
}

export function maybeGetThumbnailExtension(imageUrl: string): string | null {
  try {
    const pathname = new URL(imageUrl).pathname;
    const fileName = pathname.split("/").pop() ?? "";
    const match = /\.([a-zA-Z0-9]+)$/.exec(fileName);
    const extension = match?.[1];
    return extension ? extension.toLowerCase() : null;
  } catch {
    return null;
  }
}

function normalizeAssetFilename(entry: ScratchAssetEntry): string | null {
  const md5ext = typeof entry.md5ext === "string" ? entry.md5ext.trim() : "";
  const fallback =
    typeof entry.assetId === "string" && typeof entry.dataFormat === "string"
      ? `${entry.assetId.trim()}.${entry.dataFormat.trim()}`
      : "";
  const candidate = md5ext || fallback;

  if (!candidate || candidate.includes("/") || candidate.includes("\\") || candidate.includes("..")) {
    return null;
  }
  return candidate;
}

export function extractAssetFilenames(project: ScratchProjectFile): string[] {
  const names = new Set<string>();
  for (const target of project.targets ?? []) {
    for (const costume of target.costumes ?? []) {
      const normalized = normalizeAssetFilename(costume);
      if (normalized) {
        names.add(normalized);
      }
    }
    for (const sound of target.sounds ?? []) {
      const normalized = normalizeAssetFilename(sound);
      if (normalized) {
        names.add(normalized);
      }
    }
  }
  return [...names];
}

export async function fetchProjectInfo(projectId: number): Promise<{
  status: number;
  text: string;
  info?: ScratchProjectInfo;
}> {
  const response = await fetch(`${SCRATCH_INFO_API_BASE}/${projectId}`);
  const text = await response.text();
  if (!response.ok) {
    return {
      status: response.status,
      text,
    };
  }

  let info: ScratchProjectInfo;
  try {
    info = JSON.parse(text) as ScratchProjectInfo;
  } catch {
    throw new Error(`Failed to parse info.json for project ${projectId}`);
  }

  return {
    status: response.status,
    text,
    info,
  };
}

export async function fetchProjectJson(projectId: number, projectToken?: string): Promise<{
  text: string;
  project: ScratchProjectFile;
}> {
  const baseUrl = `${SCRATCH_PROJECT_API_BASE}/${projectId}`;
  const urls: string[] = [];

  // scratch-api-unofficial-docs documents that project_token can be required.
  if (projectToken) {
    urls.push(`${baseUrl}?token=${encodeURIComponent(projectToken)}`);
  }
  urls.push(baseUrl);

  let lastStatus = 0;
  for (const url of urls) {
    const response = await fetch(url);
    if (!response.ok) {
      lastStatus = response.status;
      continue;
    }
    const text = await response.text();
    let project: ScratchProjectFile;
    try {
      project = JSON.parse(text) as ScratchProjectFile;
    } catch {
      throw new Error(`Failed to parse project.json for project ${projectId}`);
    }
    return { text, project };
  }

  throw new Error(`Failed to fetch project.json for ${projectId} (last status: ${lastStatus})`);
}

export async function fetchBinary(url: string): Promise<ArrayBuffer | null> {
  const response = await fetch(url);
  if (!response.ok) {
    return null;
  }
  return response.arrayBuffer();
}

export async function downloadAssetContent(assetFilename: string): Promise<ArrayBuffer | null> {
  const encoded = encodeURIComponent(assetFilename);
  const candidates = [
    `${SCRATCH_ASSET_API_BASE}/internalapi/asset/${encoded}/get/`,
    `${SCRATCH_ASSET_API_BASE}/${encoded}`,
  ];
  for (const candidate of candidates) {
    const body = await fetchBinary(candidate);
    if (body) {
      return body;
    }
  }
  return null;
}

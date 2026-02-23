export type UnknownObject = Record<string, unknown>;

export interface ScratchProjectInfo extends UnknownObject {
  history?: {
    modified?: string;
  };
  image?: string;
  project_token?: string;
}

export interface ScratchAssetEntry extends UnknownObject {
  md5ext?: string;
  assetId?: string;
  dataFormat?: string;
}

export interface ScratchTarget extends UnknownObject {
  costumes?: ScratchAssetEntry[];
  sounds?: ScratchAssetEntry[];
}

export interface ScratchProjectFile extends UnknownObject {
  targets?: ScratchTarget[];
}

export interface ScrapeOptions {
  command: "scrape";
  outDir: string;
  dataset: string;
  skipExisting: boolean;
  recordNotFound: boolean;
  cacheDir: string;
  concurrency: number;
  projectFilesPath?: string;
}

export interface UploadOptions {
  command: "upload";
  path: string;
  dataset: string;
}

export type CliOptions = ScrapeOptions | UploadOptions;

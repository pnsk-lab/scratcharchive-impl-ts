#!/usr/bin/env bun

import { runMakeProjectListFromUsers, runScrape, runUpload } from "./archive.ts";
import { parseCli, printUsage } from "./cli.ts";

try {
  const options = parseCli(Bun.argv.slice(2));
  if (!options) {
    printUsage();
    process.exit(0);
  }

  if (options.command === "scrape") {
    await runScrape(options);
  } else if (options.command === "upload") {
    await runUpload(options);
  } else {
    await runMakeProjectListFromUsers(options);
  }
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[error] ${message}`);
  process.exit(1);
}

import { startPurge } from "./purge";
import { startIngestService } from "./server";
import { startClearPage, startSync } from "./sync";

/** Single entry point bundled to dist/tars-health.cjs: `node tars-health.cjs <serve|sync|clear-notion|purge>`. */
const command = process.argv[2];

async function run(): Promise<number> {
  switch (command) {
    case "serve":
      startIngestService();
      return -1; // keeps running
    case "sync":
      return startSync();
    case "clear-notion":
      return startClearPage();
    case "purge":
      return startPurge();
    default:
      console.error("usage: tars-health.cjs <serve|sync|clear-notion|purge>");
      return 2;
  }
}

run().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  () => {
    console.error(JSON.stringify({ event: "cli_failed", command }));
    process.exit(1);
  },
);

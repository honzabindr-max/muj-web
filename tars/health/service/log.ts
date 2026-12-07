import type { LogFn } from "./ingest-handler";

/** One JSON line per event on stdout (systemd journal). Only fixed event names, numbers and short codes. */
export const jsonLog: LogFn = (event, fields = {}) => {
  console.info(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
};

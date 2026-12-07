import type { PageBlock } from "./render";

/**
 * Minimal Notion REST client for one page (DEC-012 D2): replace the page body with the rendered blocks.
 * The integration token must be shared with this one page only. Errors carry an error code, never a body,
 * so a Notion error response cannot leak into logs.
 */

export const NOTION_VERSION = "2026-03-11";
const API = "https://api.notion.com/v1";

export class NotionSyncError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

function richText(text: string) {
  // Notion limits one rich_text item to 2000 characters.
  return [{ type: "text", text: { content: text.slice(0, 2000) } }];
}

export function toNotionBlocks(blocks: PageBlock[]): Record<string, unknown>[] {
  return blocks.map((b) => {
    switch (b.type) {
      case "heading":
        return { object: "block", type: "heading_2", heading_2: { rich_text: richText(b.text) } };
      case "bullet":
        return { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: richText(b.text) } };
      case "callout":
        return { object: "block", type: "callout", callout: { rich_text: richText(b.text), icon: { type: "emoji", emoji: b.emoji } } };
      default:
        return { object: "block", type: "paragraph", paragraph: { rich_text: richText(b.text) } };
    }
  });
}

type Options = { token: string; pageId: string; fetch?: FetchLike; sleep?: (ms: number) => Promise<void> };

const MAX_ATTEMPTS = 4;

function retryDelayMs(attempt: number, retryAfter: string | null | undefined): number {
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 30) * 1000;
  return 500 * 2 ** attempt; // 0.5 s, 1 s, 2 s
}

/** One API call. 429 (rate limit, ~3 req/s), 5xx and network errors are retried with backoff. */
async function call(opts: Options, method: string, path: string, body?: unknown): Promise<unknown> {
  const doFetch = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastCode = "notion_network";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    let response: Awaited<ReturnType<FetchLike>>;
    let parsed: unknown;
    try {
      response = await doFetch(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          "Notion-Version": NOTION_VERSION,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      // Read the body inside the retry: a connection cut after the headers fails here, not in the caller.
      if (response.ok) parsed = await response.json();
    } catch {
      lastCode = "notion_network";
      await sleep(retryDelayMs(attempt, null));
      continue;
    }
    if (response.ok) return parsed;
    lastCode = `notion_http_${response.status}`;
    if (response.status !== 429 && response.status < 500) break;
    await sleep(retryDelayMs(attempt, response.headers?.get("retry-after")));
  }
  throw new NotionSyncError(lastCode);
}

async function listChildIds(opts: Options, pageId: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const query = `?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`;
    const result = (await call(opts, "GET", `/blocks/${pageId}/children${query}`)) as {
      results?: { id?: string }[];
      has_more?: boolean;
      next_cursor?: string | null;
    };
    for (const block of result.results ?? []) if (block.id) ids.push(block.id);
    if (!result.has_more || !result.next_cursor) return ids;
    cursor = result.next_cursor;
  }
  throw new NotionSyncError("notion_too_many_blocks");
}

/**
 * Replaces the page body: append the new blocks first, then delete everything else. If the run fails halfway,
 * the page holds old + new content (never an empty page that would read as "no data = zero").
 *
 * Append is not idempotent: when Notion applied a PATCH but the response was lost, the retry appends the same
 * blocks again. So after appending, the page is listed again and only the newest `children.length` blocks (the
 * last append) are kept; every block listed before the append and every earlier copy is deleted. This also cleans
 * up leftovers of an earlier run that failed halfway.
 */
export async function replacePageContent(opts: Options, blocks: PageBlock[]): Promise<{ deleted: number; appended: number }> {
  const pageId = opts.pageId.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(pageId)) throw new NotionSyncError("notion_bad_page_id");
  const old = await listChildIds(opts, pageId);
  const children = toNotionBlocks(blocks);
  for (let i = 0; i < children.length; i += 100) {
    await call(opts, "PATCH", `/blocks/${pageId}/children`, { children: children.slice(i, i + 100) });
  }
  const after = await listChildIds(opts, pageId);
  const keep = new Set(after.slice(Math.max(0, after.length - children.length)));
  const remove = new Set([...old, ...after.filter((id) => !keep.has(id))]);
  for (const id of remove) await call(opts, "DELETE", `/blocks/${id}`);
  return { deleted: remove.size, appended: children.length };
}

/** Decommission: empty the page and leave one line saying the integration was switched off. */
export async function clearPage(opts: Options, note: string): Promise<{ deleted: number }> {
  const result = await replacePageContent(opts, [{ type: "paragraph", text: note }]);
  return { deleted: result.deleted };
}

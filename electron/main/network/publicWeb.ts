import { safePublicFetchResolved } from "../mcp/safeRemoteFetch";
import type { KeepOutStore } from "../security/keepOutStore";
import { wrapUntrusted } from "../browser/urlUtils";
import { isLiteralPrivateOrLocalUrl, publicUrl, type AddressResolver } from "./ssrfGuard";

const MAX_PUBLIC_FETCH_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;
const DEFAULT_MAX_CHARS = 20_000;
const HARD_MAX_CHARS = 40_000;

export interface PublicFetchResult {
  url: string;
  title: string;
  markdown: string;
  truncated: boolean;
  wrapped: string;
}

export interface PublicSearchItem {
  title: string;
  url: string;
  snippet: string;
}

export interface PublicSearchResult {
  query: string;
  results: PublicSearchItem[];
  wrapped: string;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number(dec);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/[ \t\r\f\v]+/g, " ")
    .trim();
}

/**
 * Converts untrusted HTML markup into compact Markdown with scripts/styles stripped
 * for low-token headless `fetch_content` agent consumption.
 */
export function htmlToCleanMarkdown(html: string): { title: string; markdown: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1]!) : "";

  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gi, "\n")
    .replace(/<(script|style|noscript|svg|template|iframe)[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  // Preserve semantic structure cleanly before tag stripping
  cleaned = cleaned
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
      const txt = stripTags(inner);
      return txt ? `\n\n${"#".repeat(Number(level))} ${txt}\n\n` : "\n";
    })
    .replace(/<a[^>]+href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_m, q1: string, q2: string, inner: string) => {
      const href = decodeHtmlEntities((q1 ?? q2 ?? "").trim());
      const label = stripTags(inner);
      if (!label) return "";
      if (!href || /^(javascript|vbscript|data):/i.test(href)) return label;
      return `[${label}](${href})`;
    })
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
      const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""));
      return `\n\n\`\`\`\n${code.trim()}\n\`\`\`\n\n`;
    })
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const txt = stripTags(inner);
      return txt ? `\`${txt}\`` : "";
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
      const txt = stripTags(inner);
      return txt ? `\n- ${txt}` : "";
    })
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const txt = stripTags(inner);
      return txt ? `\n> ${txt}\n` : "";
    })
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|header|footer|tr|table)>/gi, "\n\n")
    .replace(/<td[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, " ");

  const markdown = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, markdown };
}

async function readBoundedTextResponse(response: Response): Promise<string> {
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_PUBLIC_FETCH_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Public response exceeded the 4 MiB download cap.");
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_PUBLIC_FETCH_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error("Public response exceeded the 4 MiB download cap.");
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

const DEFAULT_WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const APP_API_USER_AGENT = "VizzardDesktop/1.4.7 (+https://vizzard.local)";

async function fetchPublicWithVerifiedRedirects(opts: {
  url: string;
  keepOut?: KeepOutStore;
  resolver?: AddressResolver;
  fetchFn?: typeof fetch;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<{ finalUrl: string; response: Response }> {
  let currentUrl = opts.url;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const validated = await publicUrl(currentUrl, opts.resolver);
    opts.keepOut?.assertAllowed(validated.url.href);
    const wireUrl = new URL(validated.url.href);
    wireUrl.hash = "";

    const init: RequestInit = {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      headers: {
        "User-Agent": DEFAULT_WEB_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,application/json,application/rss+xml;q=0.9,*/*;q=0.5",
        "Accept-Language": "en-US,en;q=0.9",
        ...opts.headers,
      },
      signal: opts.signal,
    };

    const response = opts.fetchFn
      ? await opts.fetchFn(wireUrl.href, init)
      : await safePublicFetchResolved(wireUrl.href, init, {
          pinnedAddress: validated.address,
          resolver: opts.resolver,
        });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`HTTP ${response.status} redirect missing Location header.`);
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error("Exceeded maximum public fetch redirect hops.");
      }
      const nextUrl = new URL(location, validated.url);
      if (validated.url.protocol === "https:" && nextUrl.protocol !== "https:") {
        throw new Error("HTTPS-to-HTTP redirect downgrade was blocked.");
      }
      currentUrl = nextUrl.href;
      continue;
    }

    return { finalUrl: validated.url.href, response };
  }

  throw new Error("Exceeded maximum public fetch redirect hops.");
}

/**
 * Cookie-free public web fetch (`fetch_content`) guarded by DNS SSRF checks,
 * redirect re-verification, Keep-Out firewall, and `untrustedBlock` wrapping.
 */
export async function fetchPublicContent(input: {
  url: string;
  maxChars?: number;
  keepOut?: KeepOutStore;
  resolver?: AddressResolver;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<PublicFetchResult> {
  const { finalUrl, response } = await fetchPublicWithVerifiedRedirects(input);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status} fetching public content from ${finalUrl}`);
  }

  const contentType = (response.headers.get("content-type") || "text/html").toLowerCase();
  const isTextLike =
    contentType.includes("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType.includes("xhtml");
  if (!isTextLike) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Unsupported binary content-type "${contentType.split(";")[0]}" for fetch_content.`);
  }

  const rawBody = await readBoundedTextResponse(response);
  const maxChars = Math.min(
    HARD_MAX_CHARS,
    Math.max(500, Math.floor(input.maxChars ?? DEFAULT_MAX_CHARS)),
  );

  let title = "";
  let markdown = "";
  if (contentType.includes("html") || contentType.includes("xhtml")) {
    const parsed = htmlToCleanMarkdown(rawBody);
    title = parsed.title;
    markdown = parsed.markdown;
  } else {
    markdown = rawBody.trim();
  }

  const truncated = markdown.length > maxChars;
  const clipped = truncated
    ? `${markdown.slice(0, maxChars)}\n...[truncated at ${maxChars} chars]`
    : markdown;

  const header = [
    `URL: ${finalUrl}`,
    ...(title ? [`Title: ${title}`] : []),
    "",
    clipped || "(empty document)",
  ].join("\n");

  return {
    url: finalUrl,
    title,
    markdown: clipped,
    truncated,
    wrapped: wrapUntrusted("web_content", header),
  };
}

function cleanCdataAndHtml(raw: string): string {
  const withoutCdata = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, "$1");
  return stripTags(withoutCdata);
}

function unwrapSearchResultUrl(rawHref: string): string {
  let current = decodeHtmlEntities(rawHref).trim();
  if (!current) return "";
  for (let pass = 0; pass < 4; pass += 1) {
    try {
      const resolved = current.startsWith("//")
        ? new URL(`https:${current}`)
        : current.startsWith("/")
          ? new URL(`https://duckduckgo.com${current}`)
          : new URL(current);
      if (
        (resolved.hostname === "duckduckgo.com" || resolved.hostname.endsWith(".duckduckgo.com")) &&
        resolved.pathname.startsWith("/l/") &&
        resolved.searchParams.get("uddg")
      ) {
        current = resolved.searchParams.get("uddg")!;
        continue;
      }
      if (
        (resolved.hostname === "bing.com" || resolved.hostname.endsWith(".bing.com")) &&
        resolved.pathname.includes("apiclick.aspx") &&
        resolved.searchParams.get("url")
      ) {
        current = resolved.searchParams.get("url")!;
        continue;
      }
      return resolved.href;
    } catch {
      return "";
    }
  }
  return "";
}

function pushAllowedResult(
  results: PublicSearchItem[],
  seenUrls: Set<string>,
  candidateUrl: string,
  title: string,
  snippet: string,
  keepOut: KeepOutStore | undefined,
  limit: number,
): void {
  if (results.length >= limit || !candidateUrl) return;
  const unwrapped = unwrapSearchResultUrl(candidateUrl);
  if (!unwrapped || seenUrls.has(unwrapped)) return;
  if (!/^https?:\/\//i.test(unwrapped)) return;
  if (isLiteralPrivateOrLocalUrl(unwrapped) || keepOut?.isBlocked(unwrapped)) return;
  seenUrls.add(unwrapped);
  results.push({
    title: title.trim() || unwrapped,
    url: unwrapped,
    snippet: snippet.trim(),
  });
}

function parseRssSearchItems(
  xml: string,
  results: PublicSearchItem[],
  seenUrls: Set<string>,
  keepOut: KeepOutStore | undefined,
  limit: number,
): void {
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xml)) !== null && results.length < limit) {
    const block = match[1]!;
    const titleRaw = /<title>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "";
    const linkRaw = /<link>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? "";
    const descRaw = /<description>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? "";
    const sourceRaw = /<source[^>]*>([\s\S]*?)<\/source>/i.exec(block)?.[1] ?? "";
    const pubDateRaw = /<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1] ?? "";

    const title = cleanCdataAndHtml(titleRaw);
    const link = cleanCdataAndHtml(linkRaw);
    const desc = cleanCdataAndHtml(descRaw);
    const source = cleanCdataAndHtml(sourceRaw);
    const pubDate = cleanCdataAndHtml(pubDateRaw);
    const snippetParts = [
      source && !title.includes(source) ? source : "",
      desc && desc !== title ? desc : "",
      pubDate ? pubDate.replace(/\s+GMT$/i, "") : "",
    ].filter(Boolean);

    pushAllowedResult(
      results,
      seenUrls,
      link,
      title,
      snippetParts.join(" — ").slice(0, 260),
      keepOut,
      limit,
    );
  }
}

/**
 * Cookie-free public web search (`web_search`) over verified HTTPS endpoints,
 * falling back cleanly across public engines and dropping private/Keep-Out URLs.
 */
export async function searchPublicWeb(input: {
  query: string;
  maxResults?: number;
  keepOut?: KeepOutStore;
  resolver?: AddressResolver;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}): Promise<PublicSearchResult> {
  const query = input.query.trim();
  if (!query) {
    throw new Error("A non-empty search query is required.");
  }
  const limit = Math.min(15, Math.max(1, Math.floor(input.maxResults ?? 8)));
  const results: PublicSearchItem[] = [];
  const seenUrls = new Set<string>();

  const tryFetchText = async (
    url: string,
    headers?: Record<string, string>,
  ): Promise<{ ok: boolean; status: number; body: string }> => {
    const { response } = await fetchPublicWithVerifiedRedirects({
      url,
      keepOut: input.keepOut,
      resolver: input.resolver,
      fetchFn: input.fetchFn,
      headers,
      signal: input.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status, body: "" };
    }
    const body = await readBoundedTextResponse(response);
    return { ok: true, status: response.status, body };
  };

  // 1. Primary: DuckDuckGo HTML when served cleanly (status 200 without anomaly challenge)
  const ddgEndpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  try {
    const ddg = await tryFetchText(ddgEndpoint);
    if (ddg.ok && ddg.status === 200 && !/anomaly-modal|challenge-form/i.test(ddg.body)) {
      const anchorRegex = /<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let match: RegExpExecArray | null;
      while ((match = anchorRegex.exec(ddg.body)) !== null && results.length < limit) {
        const title = stripTags(match[2]!);
        const afterAnchor = ddg.body.slice(
          match.index + match[0].length,
          match.index + match[0].length + 1400,
        );
        const snippetMatch = /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(
          afterAnchor,
        );
        const snippet = snippetMatch ? stripTags(snippetMatch[1]!) : "";
        pushAllowedResult(results, seenUrls, match[1]!, title, snippet, input.keepOut, limit);
      }
    } else if (input.fetchFn && !ddg.ok && ddg.status >= 400) {
      throw new Error(`Public web search failed with HTTP ${ddg.status}.`);
    }
  } catch (err) {
    if (input.fetchFn) throw err;
  }

  // 2. Multi-provider public fallback when DDG returns bot challenge (HTTP 202) or 0 results
  if (results.length === 0) {
    const qEnc = encodeURIComponent(query);

    // 2a. DuckDuckGo Instant Answer JSON (structured quick facts + official links)
    try {
      const ia = await tryFetchText(
        `https://api.duckduckgo.com/?q=${qEnc}&format=json&no_html=1&skip_disambig=1`,
        { "User-Agent": APP_API_USER_AGENT, Accept: "application/json" },
      );
      if (ia.ok && ia.body) {
        const parsed = JSON.parse(ia.body) as {
          Heading?: string;
          AbstractText?: string;
          AbstractURL?: string;
          RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
        };
        if (parsed.AbstractURL && parsed.AbstractText) {
          pushAllowedResult(
            results,
            seenUrls,
            parsed.AbstractURL,
            parsed.Heading || query,
            parsed.AbstractText.slice(0, 260),
            input.keepOut,
            limit,
          );
        }
        for (const topic of parsed.RelatedTopics ?? []) {
          if (results.length >= limit) break;
          if (topic.FirstURL && topic.Text) {
            pushAllowedResult(
              results,
              seenUrls,
              topic.FirstURL,
              topic.Text.split(" - ")[0] || query,
              topic.Text.slice(0, 220),
              input.keepOut,
              limit,
            );
          }
        }
      }
    } catch {
      // Non-fatal fallback step.
    }

    // 2b. Bing News RSS & Google News RSS (direct live articles, sports scores, current events)
    const rssEndpoints = [
      `https://www.bing.com/news/search?q=${qEnc}&format=rss`,
      `https://news.google.com/rss/search?q=${qEnc}&hl=en-US&gl=US&ceid=US:en`,
    ];
    for (const rssUrl of rssEndpoints) {
      if (results.length >= limit) break;
      try {
        const rss = await tryFetchText(rssUrl);
        if (rss.ok && rss.body.includes("<item>")) {
          parseRssSearchItems(rss.body, results, seenUrls, input.keepOut, limit);
        }
      } catch {
        // Non-fatal fallback step.
      }
    }

    // 2c. Wikipedia Action API (encyclopedic & reference coverage)
    if (results.length < Math.min(4, limit)) {
      try {
        const wiki = await tryFetchText(
          `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${qEnc}&srlimit=${Math.min(5, limit)}&format=json`,
          { "User-Agent": APP_API_USER_AGENT, Accept: "application/json" },
        );
        if (wiki.ok && wiki.body) {
          const parsed = JSON.parse(wiki.body) as {
            query?: { search?: Array<{ pageid: number; title: string; snippet?: string }> };
          };
          for (const item of parsed.query?.search ?? []) {
            pushAllowedResult(
              results,
              seenUrls,
              `https://en.wikipedia.org/?curid=${item.pageid}`,
              `${item.title} - Wikipedia`,
              stripTags(item.snippet || ""),
              input.keepOut,
              limit,
            );
          }
        }
      } catch {
        // Non-fatal fallback step.
      }
    }

    // 2d. Developer / technical knowledge fallback (StackOverflow + GitHub) if still sparse
    if (results.length < 2) {
      try {
        const se = await tryFetchText(
          `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${qEnc}&pagesize=4&site=stackoverflow`,
          { "User-Agent": APP_API_USER_AGENT, Accept: "application/json" },
        );
        if (se.ok && se.body) {
          const parsed = JSON.parse(se.body) as {
            items?: Array<{ link?: string; title?: string; tags?: string[] }>;
          };
          for (const item of parsed.items ?? []) {
            if (item.link && item.title) {
              pushAllowedResult(
                results,
                seenUrls,
                item.link,
                decodeHtmlEntities(item.title),
                item.tags?.length ? `Tags: ${item.tags.slice(0, 4).join(", ")}` : "",
                input.keepOut,
                limit,
              );
            }
          }
        }
      } catch {
        // Non-fatal fallback step.
      }
    }
  }

  const formatted =
    results.length > 0
      ? results
          .map(
            (r, idx) =>
              `${idx + 1}. ${r.title}\n   URL: ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`,
          )
          .join("\n\n")
      : `No public web results found for "${query}".`;

  return {
    query,
    results,
    wrapped: wrapUntrusted("web_search", formatted),
  };
}

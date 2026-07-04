import { Type, type Static } from "typebox";
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";

const DEFAULT_BASE_URL = "http://127.0.0.1:8088";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_COUNT = 10;
const MAX_COUNT = 50;
const MAX_SNIPPET_CHARS = 500;

const searchCategories = [
  "general",
  "images",
  "videos",
  "news",
  "map",
  "music",
  "it",
  "files",
  "books",
  "science",
  "social media",
  "repos",
  "packages",
  "currency",
  "weather",
  "translate",
] as const;

const timeRanges = ["day", "week", "month", "year"] as const;
const safeSearchLevels = [0, 1, 2] as const;

const pluginConfigSchema = Type.Object(
  {
    base_url: Type.Optional(
      Type.String({
        default: DEFAULT_BASE_URL,
        description: "SearXNG instance base URL. Defaults to SEARXNG_BASE_URL or http://127.0.0.1:8088.",
      }),
    ),
    timeout_ms: Type.Optional(
      Type.Integer({
        minimum: 1_000,
        maximum: 300_000,
        default: DEFAULT_TIMEOUT_MS,
        description: "Request timeout in milliseconds.",
      }),
    ),
    default_count: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_COUNT,
        default: DEFAULT_COUNT,
        description: "Default number of results returned when the tool call omits count.",
      }),
    ),
  },
  { additionalProperties: false },
);

const searchParamsSchema = Type.Object(
  {
    query: Type.String({
      minLength: 1,
      description: "Search query string.",
    }),
    count: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_COUNT,
        default: DEFAULT_COUNT,
        description: `Maximum number of results to return. Defaults to plugin config default_count or ${DEFAULT_COUNT}.`,
      }),
    ),
    categories: Type.Optional(
      Type.Array(
        Type.Union(searchCategories.map((category) => Type.Literal(category))),
        {
          description: "SearXNG categories to search. Defaults to SearXNG's instance defaults.",
        },
      ),
    ),
    engines: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description: "Specific SearXNG engines to use, such as bing, brave, or duckduckgo.",
      }),
    ),
    time_range: Type.Optional(
      Type.Union(timeRanges.map((range) => Type.Literal(range)), {
        description: "Filter results by age.",
      }),
    ),
    language: Type.Optional(
      Type.String({
        minLength: 2,
        description: "Language code for results, such as en, zh, ja, de, or fr.",
      }),
    ),
    safesearch: Type.Optional(
      Type.Union(safeSearchLevels.map((level) => Type.Literal(level)), {
        default: 0,
        description: "Safe search level: 0=off, 1=moderate, 2=strict.",
      }),
    ),
    page: Type.Optional(
      Type.Integer({
        minimum: 1,
        default: 1,
        description: "SearXNG result page number.",
      }),
    ),
  },
  { additionalProperties: false },
);

type PluginConfig = Static<typeof pluginConfigSchema>;
type SearchParams = Static<typeof searchParamsSchema>;

type SearxngResult = {
  url: string;
  title: string;
  content?: string;
  engine?: string;
  engines?: string[];
  category?: string;
  publishedDate?: string | null;
  thumbnail?: string | null;
  img_src?: string;
  iframe_src?: string;
  author?: string;
  metadata?: string;
};

type SearxngResponse = {
  query?: string;
  number_of_results?: number;
  results?: SearxngResult[];
  suggestions?: string[];
  corrections?: string[];
  answers?: string[];
  unresponsive_engines?: [string, string][];
};

function normalizeBaseUrl(value: string | undefined): string {
  const baseUrl = value?.trim() || process.env.SEARXNG_BASE_URL?.trim() || DEFAULT_BASE_URL;
  return baseUrl.replace(/\/+$/u, "");
}

function normalizeCount(value: number | undefined, config: PluginConfig): number {
  const fallback = config.default_count ?? DEFAULT_COUNT;
  const count = value ?? fallback;
  return Math.max(1, Math.min(MAX_COUNT, Math.trunc(count)));
}

function assertHttpUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("SearXNG base_url must be a valid http:// or https:// URL.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("SearXNG base_url must use http:// or https://.");
  }
}

function buildSearchUrl(baseUrl: string, params: SearchParams): string {
  assertHttpUrl(baseUrl);
  const url = new URL(baseUrl);
  url.pathname = url.pathname.endsWith("/") ? `${url.pathname}search` : `${url.pathname}/search`;
  url.search = "";
  url.searchParams.set("q", params.query);
  url.searchParams.set("format", "json");

  if (params.categories?.length) url.searchParams.set("categories", params.categories.join(","));
  if (params.engines?.length) url.searchParams.set("engines", params.engines.join(","));
  if (params.time_range) url.searchParams.set("time_range", params.time_range);
  if (params.language) url.searchParams.set("language", params.language);
  if (params.safesearch !== undefined) url.searchParams.set("safesearch", String(params.safesearch));
  if (params.page !== undefined) url.searchParams.set("pageno", String(params.page));

  return url.toString();
}

async function fetchJson(url: string, timeoutMs: number, signal?: AbortSignal): Promise<SearxngResponse> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signals = signal ? [signal, timeoutSignal] : [timeoutSignal];
  const combinedSignal = AbortSignal.any(signals);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "OpenClaw-SearXNG-Search/1.1",
      },
      signal: combinedSignal,
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error(`SearXNG request timed out after ${timeoutMs}ms`);
    }
    throw error;
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`SearXNG API error ${response.status}: ${detail.trim() || response.statusText}`);
  }

  return (await response.json()) as SearxngResponse;
}

function truncateSnippet(value: string): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (normalized.length <= MAX_SNIPPET_CHARS) return normalized;
  return `${normalized.slice(0, MAX_SNIPPET_CHARS - 3).trimEnd()}...`;
}

function formatResult(result: SearxngResult): string {
  const lines = [`Title: ${result.title}`, `URL: ${result.url}`];

  if (result.content) lines.push(`Content: ${truncateSnippet(result.content)}`);
  if (result.category) lines.push(`Category: ${result.category}`);
  if (result.engines?.length) lines.push(`Engines: ${result.engines.join(", ")}`);
  else if (result.engine) lines.push(`Engine: ${result.engine}`);
  if (result.publishedDate) lines.push(`Published: ${result.publishedDate}`);
  if (result.author) lines.push(`Author: ${result.author}`);
  if (result.metadata) lines.push(`Metadata: ${result.metadata}`);
  if (result.img_src) lines.push(`Image: ${result.img_src}`);
  if (result.iframe_src) lines.push(`Embed: ${result.iframe_src}`);

  return lines.join("\n");
}

function formatResponse(response: SearxngResponse, params: SearchParams, count: number): string {
  const results = Array.isArray(response.results) ? response.results.slice(0, count) : [];
  const lines = [
    `Query: "${response.query || params.query}"`,
    `Total Results: ${response.number_of_results ?? results.length}`,
    `Returned Results: ${results.length}`,
    "",
  ];

  if (results.length === 0) {
    lines.push("No results found.");
  } else {
    results.forEach((result, index) => {
      lines.push(`--- Result ${index + 1} ---`);
      lines.push(formatResult(result));
      lines.push("");
    });
  }

  if (response.answers?.length) {
    lines.push(`Answers: ${response.answers.join(" | ")}`);
    lines.push("");
  }

  if (response.suggestions?.length) {
    lines.push(`Suggestions: ${response.suggestions.join(", ")}`);
    lines.push("");
  }

  if (response.corrections?.length) {
    lines.push(`Corrections: ${response.corrections.join(", ")}`);
    lines.push("");
  }

  if (response.unresponsive_engines?.length) {
    const engines = response.unresponsive_engines.map(([name, reason]) => `${name} (${reason})`);
    lines.push(`Unresponsive Engines: ${engines.join(", ")}`);
  }

  return lines.join("\n").trimEnd();
}

const pluginDescription =
  "A web search tool that runs independently of OpenClaw's built-in web_search and uses a local SearXNG search engine for completely free searches.";
const toolName = "searxng_search";
const toolLabel = "SearXNG Search";
const toolDescription =
  "Search the web with a local SearXNG search engine, independently of OpenClaw's built-in web_search, with no search API cost.";

export default defineToolPlugin({
  id: "searxng-search",
  name: "@jwongart/searxng-search",
  description: pluginDescription,
  configSchema: pluginConfigSchema,
  tools: (tool) => [
    tool({
      name: toolName,
      label: toolLabel,
      description: toolDescription,
      parameters: searchParamsSchema,
      factory: (context: { config: PluginConfig }) => ({
        name: toolName,
        label: toolLabel,
        description: toolDescription,
        parameters: searchParamsSchema,
        async execute(_toolCallId: string, rawParams: unknown, signal?: AbortSignal) {
          const params = rawParams as SearchParams;
          const baseUrl = normalizeBaseUrl(context.config.base_url);
          const timeoutMs = context.config.timeout_ms ?? DEFAULT_TIMEOUT_MS;
          const count = normalizeCount(params.count, context.config);
          const url = buildSearchUrl(baseUrl, params);
          const response = await fetchJson(url, timeoutMs, signal);

          return {
            content: [
              {
                type: "text" as const,
                text: formatResponse(response, params, count),
              },
            ],
            details: {
              ok: true,
              provider: "searxng",
              baseUrl,
              query: response.query || params.query,
              totalResults: response.number_of_results ?? null,
              returnedResults: Array.isArray(response.results) ? Math.min(response.results.length, count) : 0,
              categories: params.categories,
              engines: params.engines,
              time_range: params.time_range,
              language: params.language,
              safesearch: params.safesearch,
              page: params.page ?? 1,
            },
          };
        },
      }),
    }),
  ],
});

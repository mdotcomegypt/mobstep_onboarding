/**
 * Importing a shop that is already live on a delivery marketplace.
 *
 * The fastest catalog this service can build is the one somebody else already
 * built. Almost every restaurant in this market is listed on HungerStation,
 * Talabat or Keeta with a curated, bilingual, photographed menu — and that menu
 * is strictly better than what `lib/menu.ts` can read off a photograph: real
 * prices, real descriptions, real product photography, and both Arabic and
 * English. Reading a printed menu takes three minutes and produces text; pasting
 * a link takes seconds and produces a storefront.
 *
 * This module holds the part that is neither specific to a marketplace nor
 * dependent on anything: the shape every provider returns, the image-URL
 * cleaning rule, and the headers to fetch with. It imports nothing, which is
 * the point — a provider can take what it needs from here without dragging in
 * the registry that imports it, and the parsing in each provider stays testable
 * without a database, an upload directory or a filled-in environment.
 *
 * The registry (`index.ts`) is what knows about providers and uploads.
 *
 * SECURITY: everything a provider returns is UNTRUSTED THIRD-PARTY CONTENT —
 * names, descriptions, the shop's own blurb. Wrap it with `asUntrusted()` from
 * `lib/site.ts` before it reaches the model, exactly as `inspect_website` does.
 */

export interface ScrapedItem {
  /** The marketplace's own id. The join key across locales, and across re-imports. */
  externalId: string;
  name: string;
  /** The same name in the other locale, when the marketplace has one. */
  nameSecondary?: string;
  description?: string;
  descriptionSecondary?: string;
  price?: number;
  calories?: number;
  /** Cleaned to original resolution; see `cleanImageUrl`. */
  imageUrl?: string;
}

export interface ScrapedCategory {
  externalId: string;
  name: string;
  nameSecondary?: string;
  items: ScrapedItem[];
}

export interface ScrapedVendor {
  /** Provider id, e.g. "hungerstation". */
  source: string;
  /** The page this came from, normalized. */
  url: string;
  name: string;
  nameSecondary?: string;
  logoUrl?: string;
  coverUrl?: string;
  /** What the marketplace files them under: "Burgers", "Grill". */
  cuisines: string[];
  city?: string;
  country?: string;
  currency?: string;
  location?: { latitude: number; longitude: number };
  /** ISO code of the locale in the link the owner pasted. */
  primaryLocale: string;
  secondaryLocale?: string;
  categories: ScrapedCategory[];
}

export interface ScrapeProvider {
  id: string;
  /** Whether this provider handles the URL. Hostname only — never path guessing. */
  matches(url: URL): boolean;
  scrape(url: URL): Promise<ScrapedVendor>;
}

/**
 * Strips the query and fragment off an image URL.
 *
 * Marketplace CDNs serve one asset at whatever size the page asked for, as a
 * query parameter on the canonical URL. HungerStation's menu grid requests
 * `?width=222`; the same URL without it returns the original the restaurant
 * uploaded — measured at 3200x2400 and 667 KB against the thumbnail's 7 KB.
 *
 * A 222-pixel-wide thumbnail is fine in a list and unusable as the hero image on
 * an item page, which is exactly where it would end up. So the whole query goes,
 * rather than a named parameter: the sizing keys differ per CDN (`width`, `w`,
 * `quality`, `fit`) and none of them are worth keeping.
 */
export function cleanImageUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return raw;
  }
}

/**
 * A browser's headers.
 *
 * These pages sit behind Cloudflare. The vendor page itself answers a bare
 * request today, but `robots.txt` on the same host does not, so the difference
 * is a rule that can be tightened at any time — and the failure it produces is a
 * challenge page rather than an error status, which parses as "no menu here".
 * Looking like a browser costs nothing and removes a whole class of confusing
 * failure.
 */
export const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
  // A User-Agent claiming to be Chrome, unaccompanied by anything else Chrome
  // sends, is a weaker disguise than no disguise at all — the mismatch is
  // itself the signal. These are the headers a real tab emits on a top-level
  // navigation, and they cost nothing to send.
  "sec-ch-ua": '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"macOS"',
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Upgrade-Insecure-Requests": "1",
};

/**
 * Whether a response is a bot check rather than an answer.
 *
 * Worth telling apart from every other failure, because the two need opposite
 * responses: a 404 means the owner pasted the wrong link and should check it,
 * while a challenge means the link is fine and OUR address is the problem —
 * which no amount of re-pasting will fix, and which the owner must not be sent
 * chasing. `cf-mitigated` is set on a challenge; the interstitial title is the
 * fallback for the older HTML block page.
 */
export function isBotCheck(response: Response, body = ""): boolean {
  if (response.headers.get("cf-mitigated")) return true;
  if (response.status === 403 || response.status === 503) {
    const server = (response.headers.get("server") ?? "").toLowerCase();
    if (server.includes("cloudflare")) return true;
  }
  return /Just a moment|Attention Required|cf-browser-verification|Checking your browser/i.test(
    body.slice(0, 4000),
  );
}

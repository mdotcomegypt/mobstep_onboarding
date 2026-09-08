import { report } from "../progress.ts";
import { trace } from "../trace.ts";
import {
  BROWSER_HEADERS,
  cleanImageUrl,
  isBotCheck,
  type ScrapedCategory,
  type ScrapedItem,
  type ScrapedVendor,
  type ScrapeProvider,
} from "./shared.ts";

/**
 * HungerStation, read from its own server-rendered data.
 *
 * The page is Next.js and ships the entire answer in a single
 * `<script id="__NEXT_DATA__">` element: vendor, logo, cover, every section and
 * every item with price, description, calories and photograph. So this is one
 * `fetch` and a `JSON.parse` — no headless browser, no HTML parser, no new
 * dependency in a repo that deliberately has none.
 *
 * That is worth insisting on. Scraping the rendered DOM would mean shipping
 * Playwright to onboard a burger shop, and it would break on the next CSS-class
 * hash. `__NEXT_DATA__` is the contract the page itself is built from; when it
 * changes, it changes in a way we can detect and name rather than in a way that
 * silently returns four items out of forty-four.
 *
 * Two findings this file is built around, both measured against
 * `.../riyadh/sharafiyah/got-it-burger-168138`:
 *
 *  - **Locales join on the numeric id.** Swapping the `sa-en` path segment for
 *    `sa-ar` returns the same payload in Arabic with the *identical* section and
 *    item ids. So the second language is a second fetch and a map lookup, not a
 *    translation call — no model, no cost, and it is the shop's own wording
 *    rather than our guess at it.
 *  - **Item images are thumbnails.** They arrive as `?width=222`; the same URL
 *    without the query returns 3200x2400 (667 KB against 7 KB). See
 *    `cleanImageUrl`.
 *
 * SECURITY: names and descriptions here are third-party text. The caller wraps
 * them with `asUntrusted()` before the model sees them.
 */

const HOSTS = new Set(["hungerstation.com", "www.hungerstation.com"]);

/** `/sa-en/...` — country and language, always the first path segment. */
const LOCALE_SEGMENT = /^([a-z]{2})-([a-z]{2})$/;

/** A vendor slug always ends in the numeric vendor id: `got-it-burger-168138`. */
const VENDOR_SLUG = /-(\d+)$/;

export interface HungerStationLink {
  country: string;
  language: string;
  vendorId: string;
  /** The URL with the fragment dropped, which is never part of the data. */
  url: string;
}

/**
 * Reads country, language and vendor id out of a pasted link.
 *
 * Exported because the whole of it is pure, and a URL the owner pasted with a
 * `#beverages` anchor on the end — which is exactly how someone copies a link
 * after scrolling to the drinks — must not be a different link.
 */
export function parseLink(raw: string | URL): HungerStationLink {
  const url = typeof raw === "string" ? new URL(raw) : new URL(raw.toString());
  url.hash = "";

  const segments = url.pathname.split("/").filter(Boolean);
  const locale = LOCALE_SEGMENT.exec(segments[0] ?? "");
  const vendor = VENDOR_SLUG.exec(segments[segments.length - 1] ?? "");

  if (!locale || !vendor) {
    throw new Error(
      "That does not look like a HungerStation restaurant page. It should look " +
        "like hungerstation.com/sa-en/restaurants/regions/riyadh/sharafiyah/" +
        "got-it-burger-168138 — open the restaurant itself and copy the address bar.",
    );
  }

  return {
    country: locale[1] as string,
    language: locale[2] as string,
    vendorId: vendor[1] as string,
    url: url.toString(),
  };
}

/** The same page in the other language. Only the first path segment changes. */
export function alternateUrl(raw: string | URL, language: string): string {
  const link = parseLink(raw);
  const url = new URL(link.url);
  const segments = url.pathname.split("/").filter(Boolean);
  segments[0] = `${link.country}-${language}`;
  url.pathname = `/${segments.join("/")}`;
  return url.toString();
}

/** The other of the two languages HungerStation publishes. */
const otherLanguage = (language: string): string => (language === "ar" ? "en" : "ar");

// ------------------------------------------------------------------ payload

interface NextItem {
  id?: number;
  name?: string;
  description?: string | null;
  price?: string | number | null;
  calories?: number | null;
  image?: string | null;
}

interface NextSection {
  id?: number;
  name?: string;
  items?: NextItem[];
}

interface NextData {
  props?: {
    pageProps?: {
      vendor?: {
        chain_name?: string;
        logo?: string | null;
        cover_photo?: string | null;
        kitchens?: string[];
        location?: { latitude?: number; longitude?: number };
      };
      vendorMenu?: NextSection[];
      city?: { name?: { ar?: string; en?: string } };
    };
  };
}

const NEXT_DATA = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;

/**
 * Pulls the SSR payload out of the page.
 *
 * Exported so the join below can be tested against a saved page without a
 * network call.
 */
export function extractNextData(html: string): NextData {
  const match = NEXT_DATA.exec(html);
  if (!match?.[1]) {
    throw new Error(
      "HungerStation returned a page with no menu data in it — usually a bot " +
        "check. A photograph of the menu works just as well.",
    );
  }

  try {
    return JSON.parse(match[1]) as NextData;
  } catch {
    throw new Error("HungerStation's menu data could not be read.");
  }
}

/** `"14.0"` → `14`. Absent, empty or unparseable means the item has no price. */
function price(raw: string | number | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const value = typeof raw === "number" ? raw : Number.parseFloat(raw);
  return Number.isFinite(value) ? value : undefined;
}

const clean = (value: string | null | undefined): string | undefined => {
  const text = value?.trim();
  return text ? text : undefined;
};

/**
 * Builds the catalog from the primary locale, then hangs the secondary names off
 * it by id.
 *
 * Primary wins on everything except the two secondary fields. An id present in
 * only one locale — a section added between the two fetches, most plausibly —
 * keeps whatever it has rather than being dropped: half a translation is a
 * blemish, a missing item is a product a customer cannot order.
 */
export function joinLocales(primary: NextData, secondary: NextData | null): ScrapedCategory[] {
  const alternates = new Map<number, NextSection>();
  for (const section of secondary?.props?.pageProps?.vendorMenu ?? []) {
    if (typeof section.id === "number") alternates.set(section.id, section);
  }

  const categories: ScrapedCategory[] = [];

  for (const section of primary.props?.pageProps?.vendorMenu ?? []) {
    const name = clean(section.name);
    if (!name || typeof section.id !== "number") continue;

    const alternate = alternates.get(section.id);
    const alternateItems = new Map<number, NextItem>();
    for (const item of alternate?.items ?? []) {
      if (typeof item.id === "number") alternateItems.set(item.id, item);
    }

    const items: ScrapedItem[] = [];
    for (const item of section.items ?? []) {
      const itemName = clean(item.name);
      if (!itemName || typeof item.id !== "number") continue;

      const other = alternateItems.get(item.id);
      const nameSecondary = clean(other?.name);
      const descriptionSecondary = clean(other?.description);

      items.push({
        externalId: String(item.id),
        name: itemName,
        // Bilingual only when the two actually differ. A shop that types its
        // English item names into both locales would otherwise get every name
        // printed twice on every product card.
        ...(nameSecondary && nameSecondary !== itemName ? { nameSecondary } : {}),
        ...(clean(item.description) ? { description: clean(item.description) as string } : {}),
        ...(descriptionSecondary && descriptionSecondary !== clean(item.description)
          ? { descriptionSecondary }
          : {}),
        ...(price(item.price) === undefined ? {} : { price: price(item.price) as number }),
        ...(typeof item.calories === "number" ? { calories: item.calories } : {}),
        ...(item.image ? { imageUrl: cleanImageUrl(item.image) } : {}),
      });
    }

    if (items.length === 0) continue;

    const sectionSecondary = clean(alternate?.name);
    categories.push({
      externalId: String(section.id),
      name,
      ...(sectionSecondary && sectionSecondary !== name
        ? { nameSecondary: sectionSecondary }
        : {}),
      items,
    });
  }

  return categories;
}

/**
 * Told apart from a bad link on purpose.
 *
 * These two failures look identical to the owner and need opposite answers. A
 * 404 is their link — worth re-checking. A bot check is OUR address: the link
 * is perfect, and asking them to paste it again, or to check it, sends them
 * chasing something they cannot fix. The page answers fine from a laptop and is
 * challenged from a datacenter, so this is a property of where the service runs
 * and not of anything the owner did.
 */
export class BlockedError extends Error {}

async function fetchPage(url: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "follow",
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    // A timeout or DNS failure, which reads as "blocked" to everyone upstream
    // but is worth naming separately in the trace.
    const reason = (error as Error).name === "TimeoutError" ? "timeout" : (error as Error).message;
    trace("scrape.fetch_failed", { host: "hungerstation.com", reason: String(reason).slice(0, 160) });
    throw new BlockedError(
      "HungerStation did not respond in time. A photo of the menu is the quicker way in.",
    );
  }

  const body = await response.text();

  // Everything an operator needs to tell a block from a broken link, in the
  // debug log, without the owner's conversation being involved at all.
  trace("scrape.fetched", {
    status: response.status,
    bytes: body.length,
    cfMitigated: response.headers.get("cf-mitigated"),
    cfRay: response.headers.get("cf-ray"),
    server: response.headers.get("server"),
    hasPayload: body.includes("__NEXT_DATA__"),
  });

  if (isBotCheck(response, body)) {
    throw new BlockedError(
      "HungerStation is refusing automated requests from this server, so the menu " +
        "could not be read. The link is fine — this is on our side. A photo or " +
        "screenshot of the menu works just as well.",
    );
  }

  if (!response.ok) {
    throw new Error(
      `HungerStation returned ${response.status} for that page. ` +
        "Check the link is a restaurant page, or send a photo of the menu instead.",
    );
  }

  return body;
}

/**
 * The currency HungerStation prices are in.
 *
 * The payload does not carry one — the site is per-country and the prices are
 * bare numbers. Getting this wrong is not cosmetic: it is every price in the
 * app labelled in the wrong money.
 */
const CURRENCY: Record<string, string> = {
  sa: "SAR",
  ae: "AED",
  bh: "BHD",
  kw: "KWD",
  qa: "QAR",
  om: "OMR",
  eg: "EGP",
};

async function scrape(input: URL): Promise<ScrapedVendor> {
  const link = parseLink(input);
  const secondaryLanguage = otherLanguage(link.language);

  report({ label: "Opening their HungerStation page" });
  const primary = extractNextData(await fetchPage(link.url));

  // The second language is a bonus, never a requirement. A bilingual catalog is
  // better than a monolingual one; neither is worth losing the import over.
  let secondary: NextData | null = null;
  try {
    report({ label: "Reading the menu in both languages" });
    secondary = extractNextData(await fetchPage(alternateUrl(link.url, secondaryLanguage)));
  } catch (error) {
    trace("scrape.secondary_failed", {
      reason: (error as Error).message.replace(/\s+/g, " ").slice(0, 160),
    });
  }

  const vendor = primary.props?.pageProps?.vendor;
  const alternateVendor = secondary?.props?.pageProps?.vendor;
  const name = clean(vendor?.chain_name);

  if (!name) {
    throw new Error("That HungerStation page has no restaurant on it.");
  }

  const categories = joinLocales(primary, secondary);
  if (categories.length === 0) {
    throw new Error(
      `${name} has no menu published on HungerStation right now. ` +
        "A photo of the menu is the way in.",
    );
  }

  const nameSecondary = clean(alternateVendor?.chain_name);
  const city = clean(
    primary.props?.pageProps?.city?.name?.[link.language === "ar" ? "ar" : "en"],
  );
  const latitude = vendor?.location?.latitude;
  const longitude = vendor?.location?.longitude;

  return {
    source: "hungerstation",
    url: link.url,
    name,
    ...(nameSecondary && nameSecondary !== name ? { nameSecondary } : {}),
    ...(vendor?.logo ? { logoUrl: cleanImageUrl(vendor.logo) } : {}),
    ...(vendor?.cover_photo ? { coverUrl: cleanImageUrl(vendor.cover_photo) } : {}),
    cuisines: (vendor?.kitchens ?? []).filter((k): k is string => Boolean(k)),
    ...(city ? { city } : {}),
    country: link.country,
    ...(CURRENCY[link.country] ? { currency: CURRENCY[link.country] as string } : {}),
    ...(typeof latitude === "number" && typeof longitude === "number"
      ? { location: { latitude, longitude } }
      : {}),
    primaryLocale: link.language,
    ...(secondary ? { secondaryLocale: secondaryLanguage } : {}),
    categories,
  };
}

export const hungerstation: ScrapeProvider = {
  id: "hungerstation",
  matches: (url) => HOSTS.has(url.hostname.toLowerCase()),
  scrape,
};

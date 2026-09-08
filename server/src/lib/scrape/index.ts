import { eachWithProgress, report } from "../progress.ts";
import { assertFetchableUrl } from "../site.ts";
import { trace } from "../trace.ts";
import { MAX_UPLOAD_BYTES, publicUrl, sniff, storeUpload } from "../uploads.ts";
import { hungerstation } from "./hungerstation.ts";
import { BROWSER_HEADERS, type ScrapedVendor, type ScrapeProvider } from "./shared.ts";

export type {
  ScrapedCategory,
  ScrapedItem,
  ScrapedVendor,
  ScrapeProvider,
} from "./shared.ts";
export { cleanImageUrl } from "./shared.ts";

/**
 * The registry: which marketplace a pasted link belongs to.
 *
 * Dispatch is on hostname and nothing else. The agent is given one tool and one
 * URL parameter, so it never has to know — or guess — which platform a link is
 * from, and adding Talabat or Keeta changes this list and nothing above it.
 *
 * Kept separate from `shared.ts` purely so a provider can import the types and
 * helpers it needs without importing the registry that imports it.
 */
const PROVIDERS: ScrapeProvider[] = [hungerstation];

export function providerFor(url: URL): ScrapeProvider | null {
  return PROVIDERS.find((provider) => provider.matches(url)) ?? null;
}

/** Every marketplace this can read, for the messages that have to name them. */
export const supportedProviders = (): string[] => PROVIDERS.map((p) => p.id);

export async function scrapeVendor(raw: string): Promise<ScrapedVendor> {
  const url = assertFetchableUrl(raw);
  const provider = providerFor(url);

  if (!provider) {
    throw new Error(
      `${url.hostname} is not a delivery marketplace this can read yet. ` +
        `Supported: ${supportedProviders().join(", ")}. ` +
        "A photograph of the menu works for anything else.",
    );
  }

  const vendor = await provider.scrape(url);
  trace("scrape.done", {
    source: vendor.source,
    categories: vendor.categories.length,
    items: vendor.categories.reduce((n, c) => n + c.items.length, 0),
    secondary: vendor.secondaryLocale ?? null,
  });
  return vendor;
}

/**
 * Copies remote images into our own uploads and returns the new URLs by origin.
 *
 * Not an optimisation — a correctness requirement. Handing Drupal the
 * marketplace's CDN URL would make the merchant's app depend forever on a
 * competitor's infrastructure, and the failure would be silent and total: the
 * asset disappears, every product photo in the app becomes a broken image, and
 * nothing in our logs says why. Once mirrored, the app owns its pictures.
 *
 * Everything here is best-effort in the same way `lib/imagery.ts` is. A download
 * that fails is named in the trace and left out of the map; the item then falls
 * through to the branded placeholder, which is a blemish rather than a failure.
 */
export async function mirrorImages(
  sessionId: number,
  urls: string[],
  kind: string,
  label = "Saving photo",
): Promise<Map<string, string>> {
  // One asset can be shared by several items — 44 items on the example
  // restaurant carry only 39 distinct pictures — and downloading a 667 KB
  // original twice is pure waste.
  const unique = [...new Set(urls.filter(Boolean))];
  const mirrored = new Map<string, string>();
  if (unique.length === 0) return mirrored;

  const results = await eachWithProgress(
    unique,
    (_, index) => `${label} ${index + 1} of ${unique.length}`,
    async (source) => {
      const url = assertFetchableUrl(source);

      const response = await fetch(url, {
        redirect: "follow",
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`${response.status}`);

      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_UPLOAD_BYTES) {
        throw new Error(`${(bytes.length / 1024 / 1024).toFixed(1)} MB is over the limit`);
      }

      // Sniffed, never trusted from Content-Type — same rule as an owner's own
      // upload, and the reason `storeUpload` can be handed these bytes at all.
      const { ext } = sniff(bytes);
      const upload = await storeUpload(sessionId, `imported.${ext}`, bytes, kind);
      return publicUrl(upload.id);
    },
    { concurrency: 3 },
  );

  let failed = 0;
  for (const result of results) {
    if (result.value) mirrored.set(result.item, result.value);
    else failed += 1;
  }

  trace("scrape.mirrored", { kind, requested: unique.length, saved: mirrored.size, failed });
  if (failed > 0) {
    report({ label: `${mirrored.size} of ${unique.length} photos saved`, done: true });
  }

  return mirrored;
}

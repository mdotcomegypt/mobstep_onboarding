import { env } from "./env.ts";
import { report } from "./progress.ts";
import { assertFetchableUrl } from "./site.ts";
import { trace } from "./trace.ts";
import { loadUpload } from "./uploads.ts";
import { generateJson, type InlineImage } from "./vertex.ts";
import type { Palette } from "../graph/state.ts";

/**
 * Reading an app's colours off the shop's own logo.
 *
 * Until now the palette was guessed. `inspect_website` counts hex literals in a
 * page's HTML and hands the model the most frequent ones, which on a real site
 * is the theme's chrome — a WordPress template's greys and its plugin's link
 * blue — and almost never the colours on the sign above the door. On a shop with
 * no website at all there was nothing to go on but the business name.
 *
 * The logo is the one artefact that is definitely theirs, and it is an image, so
 * the answer is a vision call rather than string matching. An owner who sees
 * their own red come back is being shown their brand; an owner who sees a
 * plausible red is being shown a guess, and they can tell the difference
 * immediately.
 *
 * The model returns whole palettes rather than a list of swatches on purpose.
 * Picking the brand colour is the easy half; deciding what text on top of it
 * should be, and what the page behind it should be, is the half that goes wrong
 * — and a dark logo colour used as a surface is an unreadable app.
 */

export interface LogoBrand {
  /** Dominant colours actually present in the mark, most prominent first. */
  colors: string[];
  /** Complete, ready-to-show schemes built from them. */
  palettes: Array<Palette & { name: string }>;
  /** One sentence for the owner, in their terms. */
  notes: string;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

const PROMPT = `
You are looking at a shop's logo. Read the colours out of it and turn them into
a colour scheme for their mobile app.

First, name the colours that are actually IN the mark — the ink, not the
background it happens to be sitting on, and not a colour you think would suit
them. Most prominent first, at most five, as 6-digit hex.

Then build TWO OR THREE complete schemes from those colours.

Rules for every scheme:
- \`brand\` must be a colour from the logo, or a very close relative of one. This
  is the whole point: the owner has to recognise it.
- \`onBrand\` is text and icons sitting ON \`brand\`. Near-white or near-black,
  whichever is genuinely readable on it. Never a mid-tone.
- \`surface\` is the page behind everything. Near-white, or near-black for a
  deliberately dark scheme. A saturated logo colour is never a surface.
- \`onSurface\` is the body text. It must be comfortably readable on \`surface\` —
  aim for a contrast ratio of at least 7:1.
- \`border\` is a hairline: a step away from \`surface\`, not from \`brand\`.
- Give each one a short plain-language \`name\` the owner would use, like
  "Their red, light" or "Charcoal and gold".
- The schemes must be genuinely different from each other. Two shades of the
  same idea is one option, not two.

If the logo is essentially monochrome, say so in \`notes\` and build the schemes
around that single colour plus a neutral.

Return JSON:
{
  "colors": ["#c81e2d", "#f4e8d0"],
  "palettes": [
    { "name": "...", "brand": "#c81e2d", "onBrand": "#ffffff",
      "surface": "#fffaf5", "onSurface": "#1c1917", "border": "#e7ded4" }
  ],
  "notes": "One sentence on what the logo's colours are."
}
`.trim();

const isHex = (value: unknown): value is string => typeof value === "string" && HEX.test(value);

/**
 * Keeps only schemes that are complete and well-formed.
 *
 * The palette goes straight into Drupal's design-system tokens, and a malformed
 * value there is not a bad colour — it is a token the Android theme cannot
 * parse, which is a build failure two steps later with nothing pointing back
 * here. Dropping a bad option costs one option; passing it on costs the app.
 */
export function usablePalettes(raw: unknown): Array<Palette & { name: string }> {
  if (!Array.isArray(raw)) return [];

  const clean: Array<Palette & { name: string }> = [];
  for (const option of raw) {
    const { name, brand, onBrand, surface, onSurface, border } = (option ?? {}) as Record<
      string,
      unknown
    >;
    if (!isHex(brand) || !isHex(onBrand) || !isHex(surface) || !isHex(onSurface)) continue;

    clean.push({
      name: typeof name === "string" && name.trim() ? name.trim() : "From your logo",
      brand,
      onBrand,
      surface,
      onSurface,
      // A missing hairline is not worth losing a scheme over; the surface is a
      // safe stand-in until the owner picks.
      border: isHex(border) ? border : surface,
    });
  }
  return clean;
}

export async function analyzeLogo(
  image: InlineImage,
  businessName: string,
  businessType: string,
): Promise<LogoBrand> {
  report({ label: "Reading the colours off your logo" });

  const answer = await generateJson<{
    colors?: unknown;
    palettes?: unknown;
    notes?: unknown;
  }>(
    [
      PROMPT,
      "",
      `The shop is "${businessName || "a shop"}"${
        businessType ? `, a ${businessType}` : ""
      }.`,
    ].join("\n"),
    {
      // Judging what is the mark and what is the backdrop, and whether text will
      // read on a colour, is the same class of call as extracting a menu.
      model: env.vertex.reasonModel,
      images: [image],
      timeoutMs: 90_000,
      attempts: 3,
    },
  );

  const palettes = usablePalettes(answer.palettes).slice(0, 3);
  const colors = Array.isArray(answer.colors) ? answer.colors.filter(isHex).slice(0, 5) : [];

  trace("brand.logo_read", { colors: colors.length, palettes: palettes.length });

  if (palettes.length === 0) {
    throw new Error("No usable colour scheme could be read from that logo.");
  }

  return {
    colors,
    palettes,
    notes: typeof answer.notes === "string" ? answer.notes.trim() : "",
  };
}

/**
 * The bytes behind a logo URL, wherever it came from.
 *
 * Three sources reach this: an image we mirrored out of a marketplace, one this
 * service generated, and one `inspect_website` found on the owner's own page.
 * The first two are already ours and are read off disk — fetching our own
 * `/api/files/…` URL over HTTP would work and would be absurd, and it would fail
 * outright in the simulator, which has no listener on `PUBLIC_ORIGIN`.
 */
export async function loadImage(url: string): Promise<InlineImage> {
  const ours = /\/api\/files\/([0-9a-f]{64})$/.exec(url);
  if (ours?.[1]) {
    const file = await loadUpload(ours[1]);
    if (!file) throw new Error("That logo is no longer on file.");
    return { mime: file.meta.mime, bytes: file.bytes };
  }

  const safe = assertFetchableUrl(url);
  const response = await fetch(safe, {
    redirect: "follow",
    headers: { "User-Agent": "MobstepOnboarding/1.0 (+https://mobstep.com)" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${safe.host} returned ${response.status} for that image.`);

  const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
  if (!type.startsWith("image/")) {
    throw new Error("That URL is not an image.");
  }

  return { mime: type, bytes: Buffer.from(await response.arrayBuffer()) };
}

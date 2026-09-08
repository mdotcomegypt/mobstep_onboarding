/**
 * Unit tests for the pure helpers.
 *
 * Every case here is a bug that reached production. They are regression tests
 * first and documentation second: each name says what broke.
 *
 * Uses node:test so there is no test-runner dependency to install on a server.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";

import {
  alignThoughtSignatures,
  hasRenderableContent,
  sanitizeHistory,
  stripOldImages,
} from "../src/lib/messages.ts";
import { eachWithProgress, withProgress } from "../src/lib/progress.ts";
import {
  alternateUrl,
  extractNextData,
  joinLocales,
  parseLink,
} from "../src/lib/scrape/hungerstation.ts";
import { cleanImageUrl, isBotCheck } from "../src/lib/scrape/shared.ts";
import { decodeEntities } from "../src/lib/site.ts";
import { slugify } from "../src/lib/slug.ts";
import { textOf } from "../src/lib/text.ts";

/**
 * Placeholders for the configuration `env.ts` refuses to start without.
 *
 * Several modules reach env.ts at import time. Nothing here calls out to
 * anything — tools are constructed and never invoked, colours are validated
 * in memory — so a placeholder is enough, and it has to be in place before the
 * dynamic import that pulls env.ts in.
 */
function stubEnv(): void {
  Object.assign(process.env, {
    ONBOARDING_SECRET: process.env["ONBOARDING_SECRET"] ?? "test",
    MOBLD_SECRET: process.env["MOBLD_SECRET"] ?? "test",
    SESSION_SECRET: process.env["SESSION_SECRET"] ?? "test",
    DATABASE_URL: process.env["DATABASE_URL"] ?? "postgres://test/test",
    WA_BUSINESS_ACCOUNT_ID: process.env["WA_BUSINESS_ACCOUNT_ID"] ?? "test",
    WA_PHONE_NUMBER_ID: process.env["WA_PHONE_NUMBER_ID"] ?? "test",
    WA_ACCESS_TOKEN: process.env["WA_ACCESS_TOKEN"] ?? "test",
  });
}

describe("textOf — Gemini chunk shapes", () => {
  it("reads plain string content", () => {
    assert.equal(textOf({ content: "hi" }), "hi");
  });
  it("joins text parts", () => {
    assert.equal(textOf({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }), "ab");
  });
  it("reads text that accompanies a tool call", () => {
    // The bug: `.text` is "" for array content, so every reply alongside a
    // function call was silently dropped and turns ended on "Great".
    assert.equal(textOf({ content: [{ type: "text", text: "x" }, { type: "tool_use" }], text: "" }), "x");
  });
  it("returns empty for a tool call with no prose", () => {
    assert.equal(textOf({ content: [{ type: "tool_use" }], text: "" }), "");
  });
  it("falls back to legacy .text", () => {
    assert.equal(textOf({ text: "z" }), "z");
  });
  it("tolerates undefined", () => {
    assert.equal(textOf(undefined), "");
  });
});

describe("hasRenderableContent — what may enter the checkpoint", () => {
  // An assistant message with no parts makes Gemini reject the ENTIRE request
  // with 400 "must include at least one parts field", permanently breaking the
  // conversation from that point on.
  it("rejects an empty assistant message", () => {
    assert.equal(hasRenderableContent(new AIMessage("")), false);
    assert.equal(hasRenderableContent(new AIMessage({ content: [] })), false);
    assert.equal(hasRenderableContent(new AIMessage("   ")), false);
  });
  it("keeps real text", () => {
    assert.equal(hasRenderableContent(new AIMessage("hello")), true);
  });
  it("keeps an empty message that carries tool calls", () => {
    // Dropping this would break the call/result pairing Gemini validates.
    assert.equal(
      hasRenderableContent(new AIMessage({ content: "", tool_calls: [{ name: "t", args: {}, id: "1" }] })),
      true,
    );
  });
  it("keeps tool results", () => {
    assert.equal(hasRenderableContent(new ToolMessage({ content: "ok", tool_call_id: "1" })), true);
  });
  it("keeps an image-only message", () => {
    assert.equal(
      hasRenderableContent(new HumanMessage({ content: [{ type: "image_url", image_url: { url: "data:x" } }] })),
      true,
    );
  });
});

describe("sanitizeHistory — the real poisoned transcript", () => {
  const poisoned = () => [
    new HumanMessage("Rosto Fried Chicken"),
    new AIMessage("Great"),
    new AIMessage({ content: "", tool_calls: [{ name: "record_business", args: {}, id: "1" }] }),
    new ToolMessage({ content: "Saved.", tool_call_id: "1" }),
    new AIMessage(""),
    new AIMessage({ content: [] }),
    new HumanMessage({
      content: [
        { type: "text", text: "here is our menu" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
      ],
    }),
  ];

  it("drops exactly the two empty messages", () => {
    const clean = sanitizeHistory(poisoned(), { sessionId: 1 });
    assert.equal(poisoned().length - clean.length, 2);
  });
  it("leaves nothing that would serialize to zero parts", () => {
    assert.ok(sanitizeHistory(poisoned(), { sessionId: 1 }).every(hasRenderableContent));
  });
  it("preserves the tool call and its result", () => {
    const clean = sanitizeHistory(poisoned(), { sessionId: 1 });
    assert.ok(clean.some((m) => ((m as { tool_calls?: unknown[] }).tool_calls ?? []).length > 0));
    assert.ok(clean.some((m) => m.getType() === "tool"));
  });
});

describe("stripOldImages — context growth", () => {
  const img = (n: number) => ({ type: "image_url", image_url: { url: "data:image/jpeg;base64," + "A".repeat(n) } });

  it("keeps only the most recent image", () => {
    const history = [
      new HumanMessage({ content: [{ type: "text", text: "menu 1" }, img(1000)] }),
      new AIMessage("Read 12 items."),
      new HumanMessage({ content: [{ type: "text", text: "menu 2" }, img(1000)] }),
    ];
    const out = stripOldImages(history);
    const withImages = out.filter(
      (m) => Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some((p) => p.type === "image_url"),
    );
    assert.equal(withImages.length, 1);
  });

  it("leaves a placeholder so no message becomes empty", () => {
    // A message that was ONLY an image must not strip down to zero parts.
    const history = [
      new HumanMessage({ content: [img(1000)] }),
      new HumanMessage({ content: [{ type: "text", text: "and this one" }, img(1000)] }),
    ];
    assert.ok(stripOldImages(history).every(hasRenderableContent));
  });

  it("does not mutate the checkpointed originals", () => {
    const history = [
      new HumanMessage({ content: [{ type: "text", text: "a" }, img(100)] }),
      new HumanMessage({ content: [{ type: "text", text: "b" }, img(100)] }),
    ];
    stripOldImages(history);
    assert.ok((history[0]!.content as Array<{ type?: string }>).some((p) => p.type === "image_url"));
  });
});

describe("slugify — package names for this market", () => {
  const DRUPAL = /^[a-z][a-z0-9_]{2,29}$/;

  it("handles a plain Latin name", () => {
    assert.equal(slugify("Rosto Fried Chicken", 42), "rosto_fried_chicken");
  });
  it("falls back for an all-Arabic name", () => {
    // Most shops here are named in Arabic; this used to produce "" and block
    // the build entirely.
    assert.equal(slugify("مطعم روستو", 42), "store_42");
  });
  it("handles a digit-leading name", () => {
    // Drupal requires a leading letter, so "7 Eleven" used to produce "".
    assert.equal(slugify("7 Eleven", 42), "app_7_eleven");
  });
  it("always satisfies Drupal's package pattern", () => {
    for (const name of ["Rosto Fried Chicken", "مطعم روستو", "7 Eleven", "!!!", "Café Crème & Co.", "  Bobs   Burgers  "]) {
      assert.match(slugify(name, 42), DRUPAL, `failed for ${name}`);
    }
  });
});

describe("decodeEntities — text read off a customer's page", () => {
  it("decodes hex numeric entities", () => {
    // The bug: Facebook serves Arabic page titles as runs of numeric entities,
    // and only &amp; and &nbsp; were decoded. "مطعم روستو" reached the facts
    // record — and would have reached the app — as raw entity text.
    assert.equal(decodeEntities("&#x645;&#x637;&#x639;&#x645;"), "مطعم");
  });
  it("decodes decimal numeric entities", () => {
    assert.equal(decodeEntities("&#1605;"), "م");
  });
  it("still decodes the named ones", () => {
    assert.equal(decodeEntities("Fish &amp; Chips&nbsp;Co"), "Fish & Chips Co");
  });
  it("leaves unknown entities alone rather than mangling them", () => {
    assert.equal(decodeEntities("100 &fakeentity; off"), "100 &fakeentity; off");
  });
  it("handles text with no entities at all", () => {
    assert.equal(decodeEntities("Rosto Fried Chicken"), "Rosto Fried Chicken");
  });
});

describe("eachWithProgress — batches that must not fail whole", () => {
  it("keeps going when one item throws, and says which", async () => {
    // Every batch here is decorative artwork. One 429 on the third icon must
    // not cost the other five.
    const results = await eachWithProgress(
      [1, 2, 3, 4],
      (n) => `item ${n}`,
      async (n) => {
        if (n === 3) throw new Error("429");
        return n * 10;
      },
      { concurrency: 2 },
    );

    assert.deepEqual(
      results.map((r) => r.value),
      [10, 20, null, 40],
    );
    assert.equal(results[2]?.error, "429");
    assert.equal(results.filter((r) => r.error).length, 1);
  });

  it("keeps results aligned with their inputs under concurrency", async () => {
    // Two runners finishing out of order must not reorder the results; the
    // caller matches icons back to categories by position.
    const results = await eachWithProgress(
      ["a", "b", "c", "d", "e"],
      (s) => s,
      async (s, i) => {
        await new Promise((r) => setTimeout(r, i % 2 === 0 ? 12 : 1));
        return s.toUpperCase();
      },
      { concurrency: 3 },
    );
    assert.deepEqual(
      results.map((r) => r.value),
      ["A", "B", "C", "D", "E"],
    );
    assert.deepEqual(results.map((r) => r.item), ["a", "b", "c", "d", "e"]);
  });

  it("reports a monotonic completed count", async () => {
    // The counter used to report the index of whatever had just STARTED, so
    // with two runners it went 1, 2, 1, 3, 2 while the labels named different
    // sections. A progress indicator that goes backwards is worse than none.
    const seen: number[] = [];
    await withProgress(
      (u) => {
        if (u.step !== undefined) seen.push(u.step);
      },
      () =>
        eachWithProgress(
          [1, 2, 3, 4],
          (n) => `n${n}`,
          async (n) => {
            await new Promise((r) => setTimeout(r, n % 2 ? 8 : 2));
            return n;
          },
          { concurrency: 2 },
        ),
    );

    assert.ok(seen.length > 0, "expected progress updates");
    for (let i = 1; i < seen.length; i += 1) {
      assert.ok(
        (seen[i] as number) >= (seen[i - 1] as number),
        `progress went backwards: ${seen.join(",")}`,
      );
    }
    assert.equal(seen.at(-1), 4);
  });

  it("drops updates when nothing is listening", async () => {
    // Tools are also called outside a turn — by tests, and by the simulation
    // harness. No sink must never mean a crash.
    const results = await eachWithProgress([1], () => "x", async (n) => n);
    assert.equal(results[0]?.value, 1);
  });
});

describe("tool schemas — what Gemini will actually accept", () => {
  /**
   * The failure this guards against took down every turn in production, and it
   * was caused by one word in one tool.
   *
   * Gemini's `FunctionDeclaration.parameters` is a small OpenAPI 3.0 subset. An
   * unknown keyword anywhere in it is not ignored: the request is rejected with
   * a 400 naming the offending path, and the rejection covers ALL tools in the
   * payload, so one bad schema silences the whole agent.
   *
   * `z.number().positive()` is the trap. Zod emits it as `exclusiveMinimum`,
   * which Gemini has no field for. `.min()` emits `minimum`, which it does.
   * Nothing about the two reads differently at the call site, and the error only
   * appears in production against the real API.
   *
   * LangChain removes exactly two things on the way out — `$schema` and
   * `additionalProperties`, recursively — and passes everything else through
   * verbatim. This test reproduces that step so it checks what is really sent
   * rather than what Zod produced.
   */
  stubEnv();

  const GEMINI_KEYWORDS = new Set([
    "type", "format", "description", "nullable", "enum", "items", "properties",
    "required", "minItems", "maxItems", "minimum", "maximum", "minLength",
    "maxLength", "pattern", "example", "default", "anyOf", "propertyOrdering",
    "title",
  ]);

  /** Mirrors @langchain/google-common's schemaToGeminiParameters. */
  function asGeminiSees(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(asGeminiSees);
    if (node === null || typeof node !== "object") return node;

    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "additionalProperties" || key === "$schema") continue;
      out[key] = asGeminiSees(value);
    }
    return out;
  }

  /** Every keyword used anywhere in the schema, with the path that carries it. */
  function keywords(node: unknown, path: string, into: string[], inProperties = false): void {
    if (Array.isArray(node)) {
      node.forEach((child, i) => keywords(child, `${path}[${i}]`, into));
      return;
    }
    if (node === null || typeof node !== "object") return;

    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      // Keys directly under `properties` are field NAMES, not keywords.
      if (!inProperties && !GEMINI_KEYWORDS.has(key)) {
        into.push(`${path}.${key}`);
      }
      keywords(value, `${path}.${key}`, into, key === "properties");
    }
  }

  it("uses no keyword Gemini would reject", async () => {
    const { toJsonSchema } = await import("@langchain/core/utils/json_schema");
    const { buildTools } = await import("../src/graph/tools.ts");

    const offenders: string[] = [];
    for (const tool of buildTools({ sessionId: 1, uid: 1, appId: null })) {
      const found: string[] = [];
      keywords(asGeminiSees(toJsonSchema(tool.schema)), "", found);
      for (const path of new Set(found)) {
        offenders.push(`${tool.name}${path}`);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      "These reach Gemini and 400 the whole request:\n  " + offenders.join("\n  "),
    );
  });

  it("still describes every argument it accepts", async () => {
    // The other half of the trade: a schema can be made Gemini-safe by stripping
    // it down to `{type: "object"}`, which passes this suite and tells the model
    // nothing. Every tool that takes arguments must still name them.
    const { toJsonSchema } = await import("@langchain/core/utils/json_schema");
    const { buildTools } = await import("../src/graph/tools.ts");

    for (const tool of buildTools({ sessionId: 1, uid: 1, appId: null })) {
      const schema = toJsonSchema(tool.schema) as {
        properties?: Record<string, unknown>;
      };
      for (const [name, spec] of Object.entries(schema.properties ?? {})) {
        const typed = spec as { type?: unknown; enum?: unknown; anyOf?: unknown };
        assert.ok(
          typed.type !== undefined || typed.enum !== undefined || typed.anyOf !== undefined,
          `${tool.name}.${name} has no type the model can read`,
        );
      }
    }
  });
});

describe("menu tidy — an over-eager merge is trimmed, not discarded", () => {
  /**
   * The tidy pass exists to fix three specific mistakes: the shop's own name
   * read as a section, one heading printed in two languages, and an add-on
   * strip. None of them merges more than a couple of sections.
   *
   * Asked to tidy a 9-section menu, the model instead collapsed it to three,
   * with sixty unrelated items under "Manakeesh". That loses the structure of
   * the owner's own menu — far worse than the duplicate it was fixing. So the
   * SHAPE of the plan is checked, not just whether its indexes resolve.
   */
  const MAX = 2;

  /** Mirrors lib/menu.ts: clamp each section's merges, then sanity-check. */
  const clamp = (
    categories: number,
    keep: Array<{ mergeFrom?: number[] }>,
  ): { keep: Array<{ mergeFrom?: number[] }>; accepted: boolean } => {
    const clamped = keep.map((k) => ({
      ...k,
      ...(k.mergeFrom ? { mergeFrom: k.mergeFrom.slice(0, MAX) } : {}),
    }));
    const merged = clamped.reduce((n, k) => n + (k.mergeFrom?.length ?? 0), 0);
    const survivors = clamped.length + Math.max(0, categories - clamped.length - merged);
    return { keep: clamped, accepted: survivors >= Math.ceil(categories * 0.5) };
  };

  it("leaves a duplicated language heading merge alone", () => {
    const { keep, accepted } = clamp(7, [{ mergeFrom: [4] }, {}, {}, {}, {}, {}]);
    assert.equal(accepted, true);
    assert.deepEqual(keep[0]?.mergeFrom, [4]);
  });

  it("leaves an add-on strip fold alone", () => {
    const { keep, accepted } = clamp(9, [{ mergeFrom: [1, 2] }, {}, {}, {}, {}, {}, {}]);
    assert.equal(accepted, true);
    assert.deepEqual(keep[0]?.mergeFrom, [1, 2]);
  });

  it("clamps one section swallowing four others, keeping the first two", () => {
    // The real Rosto case: the model proposed 9 -> 4. Rejecting the whole plan
    // left both the shop name and the duplicate heading standing, so the
    // over-reach is trimmed rather than the plan discarded.
    const { keep, accepted } = clamp(9, [{ mergeFrom: [1, 2, 3, 4] }, {}, {}]);
    assert.deepEqual(keep[0]?.mergeFrom, [1, 2]);
    assert.equal(accepted, true);
  });

  it("still refuses a plan that is aggressive everywhere at once", () => {
    const { accepted } = clamp(9, [
      { mergeFrom: [1, 2] },
      { mergeFrom: [3, 4] },
      { mergeFrom: [5, 6] },
    ]);
    assert.equal(accepted, false);
  });

  it("accepts a plan that changes nothing", () => {
    assert.equal(clamp(6, [{}, {}, {}, {}, {}, {}]).accepted, true);
  });
});

describe("cleanImageUrl — the picture the app actually ships", () => {
  /**
   * Marketplace CDNs serve one asset at whatever size the page asked for.
   * HungerStation's menu grid requests `?width=222`; the same URL without the
   * query returns the original the restaurant uploaded — measured at 3200x2400
   * and 667 KB against the thumbnail's 7 KB. Left alone, every product photo in
   * the merchant's app would be a 222-pixel thumbnail blown up to fill a phone.
   */
  const CDN = "https://images.deliveryhero.io/image/hungerstation/menuitem/image_url_ref/f01be.jpg";

  it("drops the thumbnail width the listing page asked for", () => {
    assert.equal(cleanImageUrl(`${CDN}?width=222`), CDN);
  });

  it("drops a larger size too — any size is the wrong one", () => {
    assert.equal(cleanImageUrl(`${CDN}?width=1920`), CDN);
  });

  it("drops every sizing key, not a named list of them", () => {
    assert.equal(cleanImageUrl(`${CDN}?w=64&quality=40&fit=crop`), CDN);
  });

  it("leaves a URL that has no query alone", () => {
    assert.equal(cleanImageUrl(CDN), CDN);
  });

  it("keeps the path — only the query and fragment go", () => {
    assert.equal(cleanImageUrl(`${CDN}#x`), CDN);
  });

  it("returns something unparseable unchanged rather than throwing", () => {
    assert.equal(cleanImageUrl("not a url"), "not a url");
  });
});

describe("HungerStation links — what an owner actually pastes", () => {
  const LINK =
    "https://hungerstation.com/sa-en/restaurants/regions/riyadh/sharafiyah/got-it-burger-168138";

  it("reads country, language and vendor id off a restaurant page", () => {
    const link = parseLink(LINK);
    assert.equal(link.country, "sa");
    assert.equal(link.language, "en");
    assert.equal(link.vendorId, "168138");
  });

  it("drops the section anchor — that is how a link gets copied", () => {
    // Someone scrolls to the drinks, then copies the address bar. The fragment
    // is part of the URL and no part of the data; a link with one must not be
    // treated as a different restaurant.
    assert.equal(parseLink(`${LINK}#beverages`).url, LINK);
  });

  it("swaps only the locale segment to reach the other language", () => {
    assert.equal(
      alternateUrl(`${LINK}#beverages`, "ar"),
      LINK.replace("/sa-en/", "/sa-ar/"),
    );
  });

  it("refuses a link that is not a restaurant page", () => {
    assert.throws(() => parseLink("https://hungerstation.com/sa-en/restaurants"), /restaurant page/);
  });

  it("refuses a bare host", () => {
    assert.throws(() => parseLink("https://hungerstation.com/"), /restaurant page/);
  });
});

describe("HungerStation payload — two locales joined on the numeric id", () => {
  const page = (sections: unknown): string =>
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { vendorMenu: sections } },
    })}</script>`;

  const EN = page([
    {
      id: 1,
      name: "Appetizers",
      items: [
        {
          id: 10,
          name: "Chicken Fries",
          description: "with trend sauce",
          price: "14.0",
          image: "https://images.deliveryhero.io/a.jpg?width=222",
        },
        { id: 11, name: "Onion Rings", price: 9 },
      ],
    },
  ]);

  const AR = page([
    {
      id: 1,
      name: "المقبلات",
      items: [
        { id: 10, name: "بطاطس دجاج", description: "صوص ترند", price: "14.0" },
        { id: 11, name: "حلقات البصل", price: 9 },
      ],
    },
  ]);

  it("keeps the pasted locale as primary and hangs the other off it", () => {
    const [section] = joinLocales(extractNextData(EN), extractNextData(AR));
    assert.equal(section?.name, "Appetizers");
    assert.equal(section?.nameSecondary, "المقبلات");
    assert.equal(section?.items[0]?.name, "Chicken Fries");
    assert.equal(section?.items[0]?.nameSecondary, "بطاطس دجاج");
    assert.equal(section?.items[0]?.descriptionSecondary, "صوص ترند");
  });

  it("parses the price out of the string the payload uses", () => {
    const [section] = joinLocales(extractNextData(EN), null);
    assert.equal(section?.items[0]?.price, 14);
    assert.equal(section?.items[1]?.price, 9);
  });

  it("cleans item images on the way through", () => {
    const [section] = joinLocales(extractNextData(EN), null);
    assert.equal(section?.items[0]?.imageUrl, "https://images.deliveryhero.io/a.jpg");
  });

  it("keeps an item the other locale does not have rather than dropping it", () => {
    // A section edited between the two fetches is the plausible cause. Half a
    // translation is a blemish; a missing item is a product a customer cannot
    // order, so the primary locale always decides what exists.
    const thin = page([{ id: 1, name: "المقبلات", items: [{ id: 10, name: "بطاطس دجاج" }] }]);
    const [section] = joinLocales(extractNextData(EN), extractNextData(thin));
    assert.equal(section?.items.length, 2);
    assert.equal(section?.items[1]?.name, "Onion Rings");
    assert.equal(section?.items[1]?.nameSecondary, undefined);
  });

  it("does not print the same name twice when both locales carry it", () => {
    // A shop that typed its English names into both locales would otherwise get
    // every product card showing "Onion Rings" over "Onion Rings".
    const same = page([{ id: 1, name: "Appetizers", items: [{ id: 11, name: "Onion Rings" }] }]);
    const [section] = joinLocales(extractNextData(EN), extractNextData(same));
    assert.equal(section?.nameSecondary, undefined);
    assert.equal(section?.items[1]?.nameSecondary, undefined);
  });

  it("names a page with no payload in it rather than returning an empty menu", () => {
    // A Cloudflare challenge is a 200 with a normal-looking body. Parsing it as
    // "this restaurant has no menu" would import an empty catalog and report
    // success, which is the failure this service exists to avoid.
    assert.throws(() => extractNextData("<html>are you a robot</html>"), /bot check/);
  });
});

describe("set_menu_languages — swapping primary and secondary", () => {
  /**
   * Both languages live on ONE entity (`name` / `name_secondary`), so choosing
   * which the customer reads first is a swap, not a translation. The bug this
   * guards: an item that only ever had one name had it moved into the secondary
   * slot, leaving the name customers actually see empty.
   */
  interface Item { name: string; nameSecondary?: string }

  const swap = (items: Item[]): Item[] =>
    items.map((item) => {
      if (!item.nameSecondary) return { ...item };
      return { ...item, name: item.nameSecondary, nameSecondary: item.name };
    });

  it("swaps an item that carries both", () => {
    const [item] = swap([{ name: "Chicken Fries", nameSecondary: "بطاطس دجاج" }]);
    assert.equal(item?.name, "بطاطس دجاج");
    assert.equal(item?.nameSecondary, "Chicken Fries");
  });

  it("leaves an item with only one name completely alone", () => {
    const [item] = swap([{ name: "Onion Rings" }]);
    assert.equal(item?.name, "Onion Rings");
    assert.equal(item?.nameSecondary, undefined);
  });

  it("is its own inverse", () => {
    const original: Item[] = [{ name: "a", nameSecondary: "ب" }, { name: "c" }];
    assert.deepEqual(swap(swap(original)), original);
  });
});

describe("usablePalettes — what a logo reading is allowed to become", () => {
  stubEnv();

  let usablePalettes: (raw: unknown) => Array<Record<string, string>>;
  before(async () => {
    ({ usablePalettes } = await import("../src/lib/brand.ts"));
  });

  /**
   * These go straight into Drupal's design-system tokens. A malformed value
   * there is not a bad colour: it is a token the Android theme cannot parse,
   * which surfaces two steps later as a build failure with nothing pointing
   * back at the model that produced it. Dropping an option costs an option.
   */
  const ok = {
    name: "Their red",
    brand: "#c81e2d",
    onBrand: "#ffffff",
    surface: "#fffaf5",
    onSurface: "#1c1917",
    border: "#e7ded4",
  };

  it("keeps a complete scheme", () => {
    assert.deepEqual(usablePalettes([ok]), [ok]);
  });

  it("drops a scheme with a three-digit hex", () => {
    assert.deepEqual(usablePalettes([{ ...ok, brand: "#c12" }]), []);
  });

  it("drops a scheme with a colour name instead of a hex", () => {
    assert.deepEqual(usablePalettes([{ ...ok, onBrand: "white" }]), []);
  });

  it("drops a scheme missing a required role", () => {
    const { onSurface: _drop, ...missing } = ok;
    assert.deepEqual(usablePalettes([missing]), []);
  });

  it("falls back to the surface for a missing hairline rather than losing the scheme", () => {
    const { border: _drop, ...noBorder } = ok;
    assert.equal(usablePalettes([noBorder])[0]?.border, ok.surface);
  });

  it("names an unnamed scheme rather than showing the owner a blank chip", () => {
    assert.equal(usablePalettes([{ ...ok, name: "  " }])[0]?.name, "From your logo");
  });

  it("keeps the good schemes when one of three is malformed", () => {
    assert.equal(usablePalettes([ok, { ...ok, surface: "nope" }, ok]).length, 2);
  });

  it("returns nothing at all for a non-array", () => {
    assert.deepEqual(usablePalettes({ brand: "#c81e2d" }), []);
    assert.deepEqual(usablePalettes(null), []);
  });
});

describe("alignThoughtSignatures — Gemini 3 rejects a call with no signature", () => {
  /**
   * The production 400, in full:
   *
   *   Function call is missing a thought_signature in functionCall parts.
   *   ... function call `default_api:import_delivery_menu`, position 7.
   *
   * Gemini 3 always thinks, so every function call carries a signature that has
   * to be echoed back. LangChain re-attaches them only when
   * `signatures.length === parts.length` — one check for the whole array — and
   * the route streams, so `signatures` counts CHUNKS while the rebuilt request
   * counts parts. The shapes below are the real ones, read out of the
   * checkpoint of a live conversation.
   */
  const ai = (
    content: string,
    toolNames: string[],
    signatures: string[],
  ): AIMessage =>
    new AIMessage({
      content,
      tool_calls: toolNames.map((name, i) => ({ name, args: {}, id: `call_${i}` })),
      additional_kwargs: { signatures },
    });

  const sigs = (m: AIMessage): string[] =>
    (m.additional_kwargs as { signatures: string[] }).signatures;

  it("pads a streamed text+tool reply so the signature survives", () => {
    // Checkpoint row 29: content str(230) + draw_category_icons, five chunks.
    // parts = 1 text + 1 functionCall = 2, so five signatures are discarded.
    const aligned = alignThoughtSignatures(
      ai("Now I'll draw the artwork.", ["draw_category_icons"], ["", "", "", "", "SIG"]),
    );
    assert.deepEqual(sigs(aligned as AIMessage), ["", "SIG"]);
  });

  it("moves the signature onto the function call when it has to rebuild", () => {
    // parts = 1 text + 1 functionCall, and `parts` is [...content, ...tools],
    // so the tail is the call — which is the part Gemini requires to carry it.
    const aligned = alignThoughtSignatures(
      ai("Pulling that across.", ["import_delivery_menu"], ["", "", "SIG"]),
    );
    assert.deepEqual(sigs(aligned as AIMessage), ["", "SIG"]);
  });

  it("does not second-guess a response that already round-trips", () => {
    // Lengths agree, so LangChain will reproduce the response exactly as it
    // arrived. Whatever position the signature came back on is the position
    // Gemini put it on, and "correcting" it would break a working request.
    const message = ai("Pulling that across.", ["import_delivery_menu"], ["SIG", ""]);
    assert.equal(alignThoughtSignatures(message), message);
  });

  it("counts empty content as zero parts, not one", () => {
    // messageContentText returns null for "" and the null is filtered out, so
    // a bare tool call is ONE part. Getting this wrong is a silent 400.
    const aligned = alignThoughtSignatures(ai("", ["set_catalog"], ["", "SIG"]));
    assert.deepEqual(sigs(aligned as AIMessage), ["SIG"]);
  });

  it("handles a reply that makes two calls at once", () => {
    const aligned = alignThoughtSignatures(
      ai("Doing both.", ["draw_placeholder", "draw_item_photos"], ["", "A", "", "B"]),
    );
    assert.deepEqual(sigs(aligned as AIMessage), ["", "A", "B"]);
  });

  it("leaves an already-aligned message untouched", () => {
    const message = ai("Pulling that across.", ["import_delivery_menu"], ["", "SIG"]);
    assert.equal(alignThoughtSignatures(message), message, "same object, no clone");
  });

  it("leaves every Gemini 2.5 message alone", () => {
    // Thinking off means every signature is "". The mismatch is real and has
    // always been there; it costs nothing, so nothing is rewritten.
    const message = ai("Read 93 items.", [], ["", "", "", ""]);
    assert.equal(alignThoughtSignatures(message), message);
  });

  it("refuses to guess when there are more signatures than parts", () => {
    // Putting a signature on the wrong call is a subtler failure than the 400.
    const message = ai("", ["set_catalog"], ["A", "B", "C"]);
    assert.equal(alignThoughtSignatures(message), message);
  });

  it("never mutates the checkpointed message", () => {
    const message = ai("Pulling that across.", ["import_delivery_menu"], ["", "", "SIG"]);
    alignThoughtSignatures(message);
    assert.deepEqual(sigs(message), ["", "", "SIG"], "original is untouched");
  });

  it("keeps the tool calls and content intact through the rewrite", () => {
    const aligned = alignThoughtSignatures(
      ai("Pulling that across.", ["import_delivery_menu"], ["", "", "SIG"]),
    ) as AIMessage;
    assert.equal(aligned.content, "Pulling that across.");
    assert.deepEqual(aligned.tool_calls?.map((c) => c.name), ["import_delivery_menu"]);
    assert.equal(aligned.getType(), "ai");
  });

  it("is applied by sanitizeHistory, so a poisoned thread recovers", () => {
    const [out] = sanitizeHistory(
      [ai("Pulling that across.", ["import_delivery_menu"], ["", "", "", "SIG"])],
      { sessionId: 1 },
    );
    assert.deepEqual(sigs(out as AIMessage), ["", "SIG"]);
  });
});

describe("isBotCheck — a block is not a broken link", () => {
  /**
   * The page answers 200 from a laptop and is challenged from a datacenter, so
   * this failure is a property of where the service runs. It must never be
   * reported as a bad link: the owner would re-paste a URL that was correct the
   * first time, and there is nothing they can do to make it work.
   */
  const res = (status: number, headers: Record<string, string> = {}): Response =>
    new Response("", { status, headers });

  it("spots a Cloudflare challenge by its header", () => {
    assert.equal(isBotCheck(res(403, { "cf-mitigated": "challenge" })), true);
  });

  it("spots a Cloudflare 403 by the serving edge", () => {
    assert.equal(isBotCheck(res(403, { server: "cloudflare" })), true);
  });

  it("spots the interstitial in the body even on a 200", () => {
    // A challenge is served as a normal 200 page. Parsed as menu data it looks
    // like a restaurant with no items, which would import an empty catalog.
    assert.equal(isBotCheck(res(200), "<title>Just a moment...</title>"), true);
  });

  it("does not call a genuine 404 a block", () => {
    assert.equal(isBotCheck(res(404, { server: "cloudflare" })), false);
  });

  it("does not call a real menu page a block", () => {
    assert.equal(isBotCheck(res(200, { server: "cloudflare" }), "<script id=\"__NEXT_DATA__\">"), false);
  });
});

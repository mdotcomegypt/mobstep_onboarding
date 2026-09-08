import type { BaseMessage } from "@langchain/core/messages";
import { trace } from "./trace.ts";

/**
 * Message-history hygiene.
 *
 * Kept free of config and network imports so it can be unit tested directly —
 * these are the functions that carry the scar tissue, and they are worthless
 * if they are awkward to test.
 */

/**
 * Removes image data from every message except the most recent one.
 *
 * Images live in the checkpointed history forever, and this node re-sends the
 * whole history on every model call — including each tool round-trip within a
 * single turn. A 500 KB photo is ~670 KB of base64, so two or three menu
 * photographs push the request past Gemini's size limit and the turn fails with
 * an opaque 400.
 *
 * Dropping them is safe: whatever the model read out of a photo is already in
 * the facts record and in its own prior replies. Keeping the pixels buys
 * nothing and costs the conversation. A placeholder is left behind so the
 * history still reads coherently.
 */
export function stripOldImages(messages: BaseMessage[]): BaseMessage[] {
  const lastImageIndex = messages.findLastIndex(
    (m) =>
      Array.isArray(m.content) &&
      m.content.some((part) => (part as { type?: string }).type === "image_url"),
  );
  if (lastImageIndex < 0) return messages;

  return messages.map((message, index) => {
    if (index === lastImageIndex || !Array.isArray(message.content)) {
      return message;
    }

    const parts = message.content as Array<Record<string, unknown>>;
    if (!parts.some((part) => part["type"] === "image_url")) {
      return message;
    }

    const kept = parts.filter((part) => part["type"] !== "image_url");
    const dropped = parts.length - kept.length;
    // kept may now be empty (a message that was only an image); the placeholder
    // below is what stops this producing a zero-parts entry.
    kept.push({
      type: "text",
      text: `(${dropped} image${dropped === 1 ? "" : "s"} sent earlier, already read)`,
    });

    // Cloning keeps the checkpointed state untouched; only what goes to the
    // model this call is trimmed.
    const trimmed = Object.create(Object.getPrototypeOf(message)) as BaseMessage;
    Object.assign(trimmed, message, { content: kept });
    return trimmed;
  });
}

/**
 * Drops messages that would serialize to an empty `parts` array.
 *
 * Gemini rejects the whole request with
 *   400 "must include at least one parts field"
 * if any entry in `contents` has no parts. An assistant message with empty
 * content produces exactly that — and empty assistant messages are precisely
 * what this service used to write whenever a model run returned nothing.
 *
 * The consequence is worse than one lost reply: once such a message is in the
 * checkpoint it is re-sent on every later turn, so the conversation is
 * permanently broken from that point on. That is why uploading a menu failed
 * every single time while earlier turns had worked — the image was never the
 * problem, the history was.
 *
 * A message is kept when it has text, or tool calls, or is a tool result:
 * dropping an assistant message that carries tool calls, or the tool result
 * that answers it, would break the pairing Gemini validates.
 */
export function hasRenderableContent(message: BaseMessage): boolean {
  const toolCalls = (message as { tool_calls?: unknown[] }).tool_calls;
  if (Array.isArray(toolCalls) && toolCalls.length > 0) return true;
  if (message.getType() === "tool") return true;

  const content = message.content;
  if (typeof content === "string") return content.trim() !== "";

  if (Array.isArray(content)) {
    return content.some((part: unknown) => {
      if (typeof part === "string") return part.trim() !== "";
      const typed = part as { type?: string; text?: string };
      if (typed.type === "text") return (typed.text ?? "").trim() !== "";
      // Images and other non-text parts are content in their own right.
      return typed.type !== undefined;
    });
  }

  return false;
}

/**
 * How many `parts` this message's content will serialize to.
 *
 * Mirrors @langchain/google-common's `messageContentToParts`, and the detail
 * that matters is the one that is easy to miss: `messageContentText` returns
 * `null` for an empty string and the null is filtered out, so an assistant
 * message with `content: ""` and one tool call is ONE part, not two.
 */
function contentPartCount(content: unknown): number {
  if (typeof content === "string") return content.length > 0 ? 1 : 0;
  if (!Array.isArray(content)) return 0;

  return content.filter((part) => {
    if (typeof part === "string") return part.length > 0;
    const typed = part as { type?: string; text?: string };
    if (typed.type === "text") return (typed.text ?? "").length > 0;
    return typed.type !== undefined;
  }).length;
}

/**
 * Re-aligns thought signatures so Gemini 3 accepts the history back.
 *
 * Gemini 3 cannot be asked not to think — `thinkingBudget: 0` is accepted and
 * ignored, the minimum level is "low" — so every function call it makes carries
 * a `thoughtSignature`, and the API REQUIRES that signature to be echoed on the
 * matching `functionCall` part of every later request. Omit it and the whole
 * request is rejected:
 *
 *   400 Function call is missing a thought_signature in functionCall parts.
 *
 * LangChain stores those signatures in `additional_kwargs.signatures` and
 * re-attaches them positionally, but only under an all-or-nothing guard:
 *
 *   if (signatures.length === parts.length) { ...attach... }
 *
 * One length check for the entire array. And the lengths routinely disagree,
 * because the route streams: `signatures` gets one entry per streamed CHUNK,
 * while the rebuilt request has one text part plus one part per tool call. A
 * reply that writes a sentence AND calls a tool — which the system prompt asks
 * for on every turn — came back from a real conversation as two parts against
 * five signatures. So the guard fails, every signature is dropped, and the next
 * model call in the same turn is rejected.
 *
 * It stayed invisible on Gemini 2.5 for the same reason it is fatal now: with
 * thinking off, every signature in that array is the empty string, so losing
 * them costs nothing. Nothing about the mismatch changed — only the model did.
 *
 * Upgrading does not help: the guard is byte-for-byte identical in the current
 * release. So the array is rebuilt here to the length the serializer will
 * compute, with the real signatures moved onto the tail — where the tool parts
 * are, since `parts` is `[...content, ...toolCalls]` and it is the function
 * call that has to carry one. With no tool calls the tail is the text part,
 * which is also where a plain reply's signature belongs.
 *
 * Done on the way IN rather than before checkpointing, deliberately. It repairs
 * conversations that are ALREADY broken — a thread that has hit this cannot be
 * retried out of it, because the offending message is checkpointed and every
 * later request rebuilds it identically — and it leaves the stored history
 * untouched, so a wrong guess here cannot corrupt anything.
 */
export function alignThoughtSignatures(message: BaseMessage): BaseMessage {
  const kwargs = (message as { additional_kwargs?: { signatures?: unknown } }).additional_kwargs;
  const signatures = kwargs?.signatures;
  if (!Array.isArray(signatures) || signatures.length === 0) return message;

  const real = signatures.filter((s): s is string => typeof s === "string" && s.length > 0);
  // Nothing to preserve. This is every Gemini 2.5 message ever checkpointed:
  // the array is all empty strings, and a mismatch costs exactly nothing.
  if (real.length === 0) return message;

  const toolCalls = (message as { tool_calls?: unknown[] }).tool_calls ?? [];
  const target = contentPartCount(message.content) + toolCalls.length;

  if (signatures.length === target) return message;

  // More signatures than there are parts to hang them on. Guessing which to
  // drop risks putting a signature on the wrong call, which is a subtler
  // failure than the 400 — so leave it alone and let it be diagnosable.
  if (real.length > target || target === 0) {
    trace("history.signatures_unalignable", { signatures: signatures.length, parts: target, real: real.length });
    return message;
  }

  const aligned = Array.from({ length: target }, (_, i) =>
    i >= target - real.length ? (real[i - (target - real.length)] as string) : "",
  );

  const patched = Object.create(Object.getPrototypeOf(message)) as BaseMessage;
  Object.assign(patched, message, {
    additional_kwargs: { ...kwargs, signatures: aligned },
  });
  return patched;
}

export function sanitizeHistory(
  messages: BaseMessage[],
  ctx: { sessionId: number },
): BaseMessage[] {
  const kept = stripOldImages(messages).filter(hasRenderableContent).map(alignThoughtSignatures);
  const dropped = messages.length - kept.length;
  if (dropped > 0) {
    // Worth seeing: it means empty messages are still being written somewhere,
    // even though they no longer break the conversation.
    trace("history.pruned", { dropped, kept: kept.length }, { sessionId: ctx.sessionId });
  }
  return kept;
}


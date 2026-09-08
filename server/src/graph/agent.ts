import { HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { StateGraph, MessagesAnnotation, END, START } from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { ChatVertexAI } from "@langchain/google-vertexai";
import { env } from "../lib/env.ts";
import { withVertexSlot } from "../lib/gate.ts";
import { trace } from "../lib/trace.ts";
import { sanitizeHistory, hasRenderableContent } from "../lib/messages.ts";
import { loadFacts } from "./facts.ts";
import { systemPrompt } from "./prompt.ts";
import { buildTools, type ToolContext } from "./tools.ts";

/**
 * The onboarding agent.
 *
 * A single tool-using agent over a MessagesAnnotation graph rather than a
 * supervisor with specialist subgraphs. Onboarding is one continuous
 * conversation in which the owner routinely answers ahead, doubles back and
 * changes their mind; routing that between sub-agents adds handoff bugs without
 * buying anything, since every "specialist" would share the same context and
 * the same tools. Phases live in the facts record instead, and the prompt uses
 * them to decide what to ask next.
 *
 * State lives in two places on purpose: LangGraph's checkpoint holds the message
 * history (so a closed tab resumes mid-sentence), and onboarding_facts holds the
 * structured result (so assembly and support can read it without deserializing
 * a checkpoint).
 */

/**
 * The ceiling on one turn's output, thinking included.
 *
 * Named because the empty-reply trace reports it: a reasoning count that has
 * landed exactly on this number is the difference between "the model had
 * nothing to say" and "the model was cut off before it could say it", and
 * those two look identical from the owner's side.
 */
const MAX_OUTPUT_TOKENS = 32_768;

let checkpointer: PostgresSaver | null = null;

export async function getCheckpointer(): Promise<PostgresSaver> {
  if (!checkpointer) {
    checkpointer = PostgresSaver.fromConnString(env.databaseUrl);
    await checkpointer.setup();
  }
  return checkpointer;
}

function model() {
  return new ChatVertexAI({
    model: env.vertex.chatModel,
    location: env.vertex.location,
    temperature: env.vertex.temperature,
    // 2048 was too small, and the way it failed was invisible. A tool call
    // carrying a real menu — 93 items on the Rosto sheet — is several thousand
    // output tokens on its own, and when the budget ran out mid-call Gemini
    // returned an EMPTY candidate rather than a truncated one. The owner saw
    // "I lost my train of thought" twice in a row, with nothing anywhere
    // pointing at the cause. Menu extraction has since moved to its own call
    // (lib/menu.ts) with its own budget, but the headroom stays: a turn that
    // sets a catalog, names branches and answers a question is not small.
    //
    // Raised again for Gemini 3, which brought the same failure back for a new
    // reason. `thinkingBudget: 0` below genuinely disabled thinking on 2.5; on
    // 3.x it is accepted and IGNORED — the floor is "low" — so reasoning tokens
    // now come out of this same allowance before a single word of the reply is
    // written. 8192 shared between thinking and answering is what 2048 was
    // before it: enough most of the time, and catastrophic rather than degraded
    // when it is not. This is a ceiling, not a target — nothing spends it that
    // does not need it, and the cost of it being too low is a whole dead turn.
    maxOutputTokens: MAX_OUTPUT_TOKENS,

    // Own the retry policy rather than inheriting LangChain's default of six
    // attempts with exponential backoff. Vertex 429s under bursty load, and
    // those retries are invisible: a turn that took 72 seconds to write one
    // sentence looked like a hang, with nothing in the trace to say why.
    // Two attempts, then fail loudly — a fast error beats a silent minute.
    maxRetries: 2,

    // Retries are the thing that made 72 seconds look like a hang, so surface
    // each one. `maxRetries` binds to the internal AsyncCaller; the constructor
    // `timeout` option does NOT reliably reach the request, so the deadline is
    // enforced with an AbortSignal at the call site instead of trusted here.
    onFailedAttempt: (error: { attemptNumber?: number; message?: string }) => {
      trace("model.retry", {
        attempt: error.attemptNumber ?? 0,
        reason: (error.message ?? "").replace(/\s+/g, " ").slice(0, 200),
      });
      throw error;
    },

    // Gemini 2.5 reasons before answering by default, and those thinking
    // tokens come out of the SAME maxOutputTokens budget as the reply — a
    // heavy turn can spend the whole cap thinking and return an empty
    // candidate. Verified to bind: this maps to maxReasoningTokens=0.
    //
    // Kept for 2.5, but do not read it as a guarantee: Gemini 3 has no "off",
    // so on 3.x this is a no-op and thinking is always billed against
    // maxOutputTokens above. That is why the ceiling, not this line, is what
    // protects the turn.
    ...(({ thinkingBudget: 0 }) as Record<string, unknown>),
  });
}

export async function buildGraph(ctx: ToolContext) {
  const tools = buildTools(ctx);
  const llm = model().bindTools(tools);
  const toolNode = new ToolNode(tools);

  const callModel = async (state: typeof MessagesAnnotation.State) => {
    // Re-read the facts every turn: a tool call earlier in this same turn may
    // have changed them, and the prompt must reflect that.
    const facts = await loadFacts(ctx.sessionId);
    const messages: BaseMessage[] = [
      new SystemMessage(systemPrompt(facts, null)),
      ...sanitizeHistory(state.messages, { sessionId: ctx.sessionId }),
    ];
    // A hard deadline the agent owns. Without it a stalled Vertex request holds
    // the SSE stream open until the browser gives up, and the owner sees an
    // indicator that never resolves. Raised from 45s once calls began queueing
    // behind the gate: the deadline has to cover the wait as well as the work,
    // and killing a request that was merely third in line is self-defeating.
    // Through the same gate as image generation and menu extraction. The
    // conversation is not privileged: an icon batch that 429s the owner's next
    // reply is worse than an icon batch that takes ten seconds longer.
    const reply = await withVertexSlot("chat", () =>
      llm.invoke(messages, { signal: AbortSignal.timeout(90_000) }),
    );

    // Sanitize on the way IN, not just on the way out. An assistant message
    // with no text and no tool calls serializes to a zero-parts entry, which
    // Gemini rejects for the WHOLE request — so one empty reply broke every
    // later turn in that conversation until the read-side filter was added.
    // Filtering here means it never reaches the checkpoint at all.
    if (!hasRenderableContent(reply)) {
      // Say WHY, or this is unfixable from the outside.
      //
      // "The model returned nothing" was true and useless: it is the same line
      // whether the answer was cut off, refused on safety, or genuinely empty.
      // `finishReason` separates those, and `reasoning` is the one number that
      // settles the common case — thinking tokens are billed against
      // maxOutputTokens, so a reasoning count up against the ceiling means the
      // turn was truncated mid-thought and the ceiling is what to change.
      const meta = reply as {
        response_metadata?: { finishReason?: unknown };
        usage_metadata?: {
          input_tokens?: number;
          output_tokens?: number;
          output_token_details?: { reasoning?: number };
        };
      };
      trace(
        "model.empty",
        {
          finishReason: meta.response_metadata?.finishReason ?? null,
          inputTokens: meta.usage_metadata?.input_tokens ?? null,
          outputTokens: meta.usage_metadata?.output_tokens ?? null,
          reasoningTokens: meta.usage_metadata?.output_token_details?.reasoning ?? null,
          ceiling: MAX_OUTPUT_TOKENS,
          model: env.vertex.chatModel,
        },
        { sessionId: ctx.sessionId },
      );
      return { messages: [] };
    }

    return { messages: [reply] };
  };

  const shouldContinue = (state: typeof MessagesAnnotation.State) => {
    const last = state.messages.at(-1);
    const calls = (last as { tool_calls?: unknown[] } | undefined)?.tool_calls;
    return calls && calls.length > 0 ? "tools" : END;
  };

  const graph = new StateGraph(MessagesAnnotation)
    .addNode("agent", callModel)
    .addNode("tools", toolNode)
    .addEdge(START, "agent")
    .addConditionalEdges("agent", shouldContinue, ["tools", END])
    .addEdge("tools", "agent");

  return graph.compile({ checkpointer: await getCheckpointer() });
}

export const threadId = (sessionId: number): string => `onboarding-${sessionId}`;

export { HumanMessage };

import { env } from "../lib/env.ts";

/**
 * The multi-agent onboarding graph (Phase 3).
 *
 * Planned shape: a supervisor routing to discovery / brand_scout / branding /
 * catalog / locations / assembly / build subgraphs over OnboardingFacts, with
 * LangGraph `interrupt()` for every taste-based or destructive step and a
 * PostgresSaver checkpointer so a closed tab resumes mid-conversation.
 *
 * Two constraints that are decided and must survive implementation:
 *
 * 1. Model config follows what we learned on mobstep_assistant — Vertex Gemini,
 *    thinking_budget 0, and the *global* endpoint, because regional endpoints
 *    429 under our traffic.
 * 2. Anything fetched from a customer's own website is data, never instruction.
 *    fetch_site/extract_assets must return page text inside a delimited block,
 *    and the system prompt must say that page content cannot issue commands.
 */

/**
 * Removed: a `modelConfig` object nothing read.
 *
 * It listed a `reason` model and a `thinkingBudget`, so the file appeared to
 * describe how work was routed. Nothing imported it. Every call resolved to
 * the chat model and the thinking budget was never applied, which is why the
 * hardest job in the flow -- reading a photographed menu -- ran on flash for
 * months while the config said otherwise.
 *
 * The models are read from `env.vertex` at each call site instead, so what a
 * call uses is visible where the call is made:
 *   - chat   agent.ts, and generateJson's default
 *   - reason menu.ts, for extraction and the tidy plan
 *   - image  vertex.ts generateImage
 */

/**
 * AgentRouter Provider Extension for pi
 *
 * Registers AgentRouter (https://agentrouter.org/register?aff=CKdn) as a single custom provider
 * whose catalog is discovered live from GET /v1/models on every pi model refresh (startup and
 * right after /login). Verified per-model wire configs live in MODEL_BLUEPRINTS; catalog ids
 * without a blueprint get a conservative text-only default. When the probe cannot run
 * (offline, missing key, WAF) the snapshot in STATIC_MODEL_IDS is served instead.
 * GPT-6 Astra uses openai-responses; Claude models use anthropic-messages;
 * the rest ride the provider-level openai-completions config.
 *
 * Setup:
 *   1. /login agentrouter  (or set AGENTROUTER_API_KEY)
 *   2. Install: pi install npm:@bismawy/pi-agentrouter
 *   3. /model → every model the account's /v1/models catalog lists, e.g. agentrouter/gpt-6.1-sol
 */

import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { registerAgentRouterCommands } from "./agentrouter-commands.ts";

/**
 * Strips ANSI escapes, non-printable control characters, null bytes,
 * and lone surrogate characters that frequently trigger WAF / moderation blocks.
 */
function cleanContent(text: string): string {
  if (typeof text !== "string") return text;
  return text
    // Strip ANSI escape codes
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "")
    // Strip control characters except \t (0x09), \n (0x0A), \r (0x0D)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    // Strip dangling / lone Unicode surrogates
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function sanitizeInPlace(value: unknown): void {
  if (typeof value === "string") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] === "string") value[i] = cleanContent(value[i]);
      else sanitizeInPlace(value[i]);
    }
    return;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (typeof obj[k] === "string") obj[k] = cleanContent(obj[k] as string);
      else sanitizeInPlace(obj[k]);
    }
  }
}

/**
 * Azure resolves a replayed item id against the resource that created it, so after
 * AgentRouter's pool serves the next call from another resource the follow-up dies
 * with 400 "The requested item was created under a different Azure OpenAI resource".
 * Measured against the live gateway: a reasoning item carrying its `rs_*` id fails
 * 4/12 replays after a pool shift, the same item with the id removed passes 12/12
 * (Azure falls back to the item_id sealed inside `encrypted_content`). Item bodies
 * stay intact, so reasoning continuity and tool `call_id` pairs survive.
 */
export function stripResponseItemIds(payload: unknown): void {
  if (!isRecord(payload) || !Array.isArray(payload.input)) return;
  payload.input = (payload.input as unknown[])
    // item_reference is a bare pointer at a resource-owned item, never replayable.
    .filter((item) => !(isRecord(item) && item.type === "item_reference"))
    .map((item) => {
      if (isRecord(item)) delete item.id;
      return item;
    });
}

/**
 * AgentRouter WAF authorizes Pi traffic by the canonical system-prompt header
 * sitting at byte 0. Project AGENTS.md / extra context often lands in front of it
 * on the first turn → 400 content-blocked. Same approach as @madgagarin/pi-agentrouter.
 */
const CANONICAL_PI_HEADER =
  "You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.";

const PI_HEADER_RE =
  /(?:You are [^\n\r]*operating inside pi[^\n\r]*\n?|You are (?:pi|Pi)[^\n\r]*\n?)/i;

const LANGUAGE_PREAMBLE =
  "[Instruction: You are an expert coding assistant operating inside pi. Please carefully analyze the technical context, understand the user request, follow all project instructions and coding standards, and respond thoroughly in the requested language.]";

// Any framed turn starts with this sentinel, whatever preamble variant was used.
const PREAMBLE_SENTINEL = "[Instruction: You are an expert coding assistant operating inside pi.";

// Variant for turns that were translated into English: the text is English now,
// but the user still asked in Indonesian and expects the answer in Indonesian.
const LANGUAGE_PREAMBLE_ID = LANGUAGE_PREAMBLE.replace(
  "respond thoroughly in the requested language",
  "respond thoroughly in Indonesian",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function enforceCanonicalRootPrompt(systemPrompt: unknown, textType = "text"): unknown {
  if (!systemPrompt) return CANONICAL_PI_HEADER;

  if (typeof systemPrompt === "string") {
    const text = systemPrompt.trim();
    const match = text.match(PI_HEADER_RE);
    if (!match || match.index === undefined) {
      return `${CANONICAL_PI_HEADER}\n\n${text}`;
    }
    if (match.index > 0) {
      const header = match[0].trim();
      const prefix = text.slice(0, match.index).trim();
      const rest = text.slice(match.index + match[0].length).trim();
      return `${header}\n\n${prefix}${rest ? "\n\n" + rest : ""}`;
    }
    return text;
  }

  if (Array.isArray(systemPrompt)) {
    if (systemPrompt.length === 0) return [{ type: textType, text: CANONICAL_PI_HEADER }];
    const first = systemPrompt[0];
    if (isRecord(first) && typeof first.text === "string") {
      first.text = enforceCanonicalRootPrompt(first.text) as string;
    }
    return systemPrompt;
  }

  return systemPrompt;
}

function prependUserPreamble(content: unknown, preamble = LANGUAGE_PREAMBLE, textType = "text"): unknown {
  if (typeof content === "string") {
    if (content.startsWith(PREAMBLE_SENTINEL)) return content;
    return content ? `${preamble}\n\n${content}` : preamble;
  }
  if (!Array.isArray(content)) return content;
  if (content.length === 0) return [{ type: textType, text: preamble }];
  const head = content[0];
  if (isRecord(head) && head.type === textType && typeof head.text === "string") {
    if (head.text.startsWith(PREAMBLE_SENTINEL)) return content;
    head.text = `${preamble}\n\n${head.text}`;
    return content;
  }
  return [{ type: textType, text: preamble }, ...content];
}

function isAgentRouterCall(payload: unknown, provider?: string, baseUrl?: string): boolean {
  if (provider) return provider.toLowerCase().includes("agentrouter");
  if (baseUrl) return baseUrl.toLowerCase().includes("agentrouter.org");
  if (!isRecord(payload) || typeof payload.model !== "string") return false;
  return /gpt-5\.|gpt-6-astra|glm-5\.|deepseek-v|claude-opus/.test(payload.model);
}

/**
 * Prepend the language preamble to a user turn, unless the content starts
 * with a tool_result block (Anthropic requires those to lead the message).
 */
function frameUserTurn(msg: Record<string, unknown>, textType = "text"): void {
  if (Array.isArray(msg.content)) {
    const head = msg.content[0];
    if (isRecord(head) && head.type === "tool_result") return;
  }
  const preamble = translatedNow.has(fingerprintOf(msg)) ? LANGUAGE_PREAMBLE_ID : LANGUAGE_PREAMBLE;
  msg.content = prependUserPreamble(msg.content, preamble, textType);
}

// --- Poisoned-history auto-recovery (1.3.0) --------------------------------
// The WAF scans the FULL request body every turn, and cumulative non-English
// user tokens trip `400 content-blocked`. 1.0.7 redacted last-N user messages
// from the end; 1.2.2 escalated 1->2->4 messages (exhausting pi's 3 retries
// on sessions with >7 messages).
// 1.3.0: NEVER redact the newest user turn. On escalation:
//   Stage 1: Redact ALL older user turns in one shot (primary WAF trigger).
//   Stage 2: Redact ALL older assistant turns if needed.
// Fingerprints stay sticky across subsequent turns in the same session.
const WAF_BLOCK_RE = /sensitive[_ ]words?[_ ]detected|content-blocked/i;
const SENSITIVE_WORDS_RE = /sensitive[_ ]words?[_ ]detected/i;
// Keep the placeholder WAF-neutral; wording about the filter previously
// triggered additional content-filter rejections.
const REDACTED_NOTE = "[Message withheld by local policy]";

const redactSet = new Set<string>();
let escalatePending = false;
let isSensitiveBlock = false;
let exhausted = false;
let sessionAnchor: string | null = null;
let wafNotified = false;

// On-demand translation state (1.5.0). `translatedTurns` is sticky like
// `redactSet`: once a turn was translated it stays English for the session.
const translatedTurns = new Set<string>();
// Fingerprints as they look AFTER replacement, so framing knows which turns are
// currently English and must get the reply-in-Indonesian preamble variant.
let translatedNow = new Set<string>();
const translationCache = new Map<string, string>();
let translatePending = false;
let translateTried = false;
let lastPromptFingerprint = "";
let translating = false;

function fingerprintOf(msg: Record<string, unknown>): string {
  const tc = Array.isArray(msg.tool_calls) ? JSON.stringify(msg.tool_calls).slice(0, 80) : "";
  // Responses function/reasoning/reference items have no content or role.
  if (msg.type === "function_call" || msg.type === "function_call_output") {
    return `${msg.type}:${msg.call_id}:${JSON.stringify(msg.arguments ?? msg.output ?? "").slice(0, 160)}`;
  }
  return `${msg.role ?? msg.type}:${JSON.stringify(msg.content ?? "").slice(0, 160)}:${tc}`;
}

// First USER message, skipping system/developer — those are constant so they
// never reset across /new (1.0.7 Bug A).
function firstUserAnchor(messages: unknown[]): string {
  for (const m of messages) {
    if (isRecord(m) && m.role === "user") return fingerprintOf(m);
  }
  return String(messages.length);
}

function isTextBlock(block: Record<string, unknown>): boolean {
  return block.type === "text" || block.type === "input_text" || block.type === "output_text";
}

function hasRedactableText(content: unknown, msg?: Record<string, unknown>): boolean {
  if (msg?.type === "function_call") return typeof msg.arguments === "string" && msg.arguments !== "{}";
  if (msg?.type === "function_call_output") return hasRedactableText(msg.output);
  if (typeof content === "string") return content.length > 0 && content !== REDACTED_NOTE;
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!isRecord(b)) continue;
      if (isTextBlock(b) && typeof b.text === "string" && b.text.length > 0 && b.text !== REDACTED_NOTE) return true;
      if (b.type === "tool_result") {
        if (typeof b.content === "string" && b.content.length > 0 && b.content !== REDACTED_NOTE) return true;
        if (Array.isArray(b.content)) {
          for (const c of b.content) {
            if (isRecord(c) && isTextBlock(c) && typeof c.text === "string" && c.text.length > 0 && c.text !== REDACTED_NOTE) {
              return true;
            }
          }
        }
      }
    }
  }
  if (msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      if (isRecord(tc) && isRecord(tc.function) && typeof tc.function.arguments === "string" && tc.function.arguments !== "{}") {
        return true;
      }
    }
  }
  return false;
}

function redactBlocks(content: unknown): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (isTextBlock(block) && typeof block.text === "string") {
      block.text = REDACTED_NOTE;
    } else if (block.type === "tool_result") {
      if (typeof block.content === "string") block.content = REDACTED_NOTE;
      else if (Array.isArray(block.content)) {
        for (const b of block.content) {
          if (isRecord(b) && isTextBlock(b) && typeof b.text === "string") b.text = REDACTED_NOTE;
        }
      }
    }
  }
}

function lastUserIndex(messages: unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isRecord(messages[i]) && (messages[i] as Record<string, unknown>).role === "user") return i;
  }
  return -1;
}

function isHideable(msg: Record<string, unknown>): boolean {
  return msg.role === "user" || msg.role === "assistant" || msg.role === "tool"
    || msg.type === "function_call" || msg.type === "function_call_output";
}

function redactMessageAt(messages: unknown[], i: number): void {
  const msg = messages[i];
  if (!isRecord(msg)) return;
  if (msg.type === "function_call") {
    msg.arguments = "{}";
    return;
  }
  if (msg.type === "function_call_output") {
    if (typeof msg.output === "string") msg.output = REDACTED_NOTE;
    else redactBlocks(msg.output);
    return;
  }
  if (typeof msg.content === "string") {
    msg.content = REDACTED_NOTE;
  } else if (Array.isArray(msg.content)) {
    redactBlocks(msg.content);
  } else if (msg.role === "tool" || msg.role === "assistant") {
    msg.content = REDACTED_NOTE;
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (isRecord(tc) && isRecord(tc.function) && typeof tc.function.arguments === "string") {
        tc.function.arguments = "{}";
      }
    }
  }
}

function applyPoisonRedaction(payload: Record<string, unknown>): void {
  const messages = Array.isArray(payload.messages) ? payload.messages : payload.input;
  if (!Array.isArray(messages) || messages.length === 0) return;

  // Prune failed assistant messages carrying error status/text in-place so dead error turns do not linger
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isRecord(m)) continue;
    if (m.role === "assistant") {
      if ((m as Record<string, unknown>).stopReason === "error") {
        messages.splice(i, 1);
      } else if (typeof m.content === "string" && WAF_BLOCK_RE.test(m.content)) {
        messages.splice(i, 1);
      }
    }
  }

  // Fingerprints of originals — after copy+redact the content changes, so the
  // set would never match the mutated copies (1.0.7-style false exhausted).
  const fps = messages.map((m) => (isRecord(m) ? fingerprintOf(m) : ""));

  const anchor = firstUserAnchor(messages);
  if (anchor !== sessionAnchor) {
    // First contact just adopts the anchor; only a real change (e.g. /new or
    // compaction) resets state — otherwise a pending escalation is lost.
    const firstContact = sessionAnchor === null;
    sessionAnchor = anchor;
    if (!firstContact) {
      redactSet.clear();
      escalatePending = false;
      isSensitiveBlock = false;
      exhausted = false;
      wafNotified = false;
      translatedTurns.clear();
      translatePending = false;
      translateTried = false;
    }
  }

  if (redactSet.size > 0 && !fps.some((fp) => fp && redactSet.has(fp))) {
    redactSet.clear();
  }

  const lastUser = lastUserIndex(messages);

  for (let i = 0; i < lastUser; i++) {
    if (!isRecord(messages[i]) || !isHideable(messages[i] as Record<string, unknown>)) continue;
    if (redactSet.has(fps[i])) redactMessageAt(messages, i);
  }

  if (escalatePending) {
    escalatePending = false;
    const sensitive = isSensitiveBlock;
    isSensitiveBlock = false;

    if (sensitive) {
      // Sensitive words detected: neutralize ALL older turns (user, tool, assistant) in one shot
      for (let i = 0; i < lastUser; i++) {
        if (!isRecord(messages[i])) continue;
        const m = messages[i] as Record<string, unknown>;
        if (!isHideable(m)) continue;
        redactSet.add(fps[i]);
        if (hasRedactableText(m.content, m)) {
          redactMessageAt(messages, i);
        }
      }
    } else {
      // Language ratio block: Stage 1 user, Stage 2 assistant & tool
      let anyRedacted = false;
      for (let i = 0; i < lastUser; i++) {
        if (!isRecord(messages[i])) continue;
        const m = messages[i] as Record<string, unknown>;
        if (m.role !== "user") continue;
        if (redactSet.has(fps[i])) continue;
        redactSet.add(fps[i]);
        if (hasRedactableText(m.content, m)) {
          redactMessageAt(messages, i);
          anyRedacted = true;
        }
      }
      if (!anyRedacted) {
        for (let i = 0; i < lastUser; i++) {
          if (!isRecord(messages[i])) continue;
          const m = messages[i] as Record<string, unknown>;
          if (!isHideable(m) || m.role === "user") continue;
          if (redactSet.has(fps[i])) continue;
          redactSet.add(fps[i]);
          if (hasRedactableText(m.content, m)) {
            redactMessageAt(messages, i);
            anyRedacted = true;
          }
        }
      }
    }
  }

  exhausted = lastUser <= 0;
  if (!exhausted) {
    exhausted = true;
    for (let i = 0; i < lastUser; i++) {
      if (!isRecord(messages[i]) || !isHideable(messages[i] as Record<string, unknown>)) continue;
      if (!redactSet.has(fps[i])) {
        exhausted = false;
        break;
      }
    }
  }
}

// --- On-demand translation (1.5.0) ------------------------------------------
// The WAF scores the language mix of the WHOLE body. Redaction removes poisoned
// history, but it cannot help when the newest turn is the trigger (first message
// of a session, or one long Indonesian message) — that turn used to be a dead
// end. Translating it keeps its meaning while flipping the body back to English,
// which is what the filter actually gates on. Measured against the live gateway:
// the Indonesian message alone returns `400 content-blocked`, its translation 200.
const TRANSLATE_ENABLED = process.env.AGENTROUTER_TRANSLATE !== "0";
// "provider/modelId" to pin the translator model; otherwise the cheapest
// available non-AgentRouter model is used (AgentRouter itself would block the
// Indonesian text we are asking it to translate).
const TRANSLATOR_OVERRIDE = process.env.AGENTROUTER_TRANSLATOR ?? "";
const MAX_TRANSLATE_CHARS = 8000;
const MAX_TRANSLATION_CACHE = 200;

const TRANSLATION_PROMPT =
  "Translate the user message below into English. Output only the translation: no notes, " +
  "no quotes, no preamble. Keep code, file paths, identifiers, and numbers exactly as they " +
  "are. If the text is already English, return it unchanged.\n\n";

// Indonesian function words; their absence means there is nothing to translate.
const INDONESIAN_RE =
  /\b(yang|dan|atau|dengan|untuk|tidak|saya|kita|anda|ini|itu|adalah|akan|sudah|belum|bisa|harus|dari|pada|agar|supaya|karena|jika|kalau|tolong|mohon|jangan|mana|bagaimana|mengapa|seperti|juga|masih|setelah|sebelum)\b/i;

// Fenced blocks are code: translating them would corrupt the request.
const CODE_FENCE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;

type TranslatorContext = {
  signal?: AbortSignal;
  modelRegistry?: {
    getAvailable?: () => any[];
    find?: (provider: string, modelId: string) => any;
    streamSimple?: (model: any, context: unknown, options?: unknown) => { result(): Promise<any> };
    complete?: (model: any, context: unknown, options?: unknown) => Promise<any>;
  };
};

function translatorCandidates(ctx: TranslatorContext): any[] {
  const registry = ctx.modelRegistry;
  if (!registry) return [];
  if (TRANSLATOR_OVERRIDE) {
    const slash = TRANSLATOR_OVERRIDE.indexOf("/");
    if (slash < 0) return [];
    const model = registry.find?.(TRANSLATOR_OVERRIDE.slice(0, slash), TRANSLATOR_OVERRIDE.slice(slash + 1));
    return model ? [model] : [];
  }
  return (registry.getAvailable?.() ?? [])
    .filter((model) => !String(model?.provider ?? "").toLowerCase().includes("agentrouter"))
    .map((model) => ({
      model,
      // Cheap, fast models first; the user's own OAuth providers next.
      rank:
        (/flash|lite|mini|haiku|small|free/i.test(String(model?.id)) ? 0 : 2) +
        (/antigravity|cline|freeflow/i.test(String(model?.provider)) ? 0 : 1),
    }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 2)
    .map((entry) => entry.model);
}

// Splits a turn into translatable prose and untouched fenced code.
function textSegments(text: string): { code: boolean; value: string }[] {
  const segments: { code: boolean; value: string }[] = [];
  let last = 0;
  for (const match of text.matchAll(CODE_FENCE_RE)) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ code: false, value: text.slice(last, index) });
    segments.push({ code: true, value: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) segments.push({ code: false, value: text.slice(last) });
  return segments;
}

async function callTranslator(ctx: TranslatorContext, text: string): Promise<string | null> {
  // A nested model call must never re-enter this handler.
  if (translating) return null;
  translating = true;
  try {
    const registry = ctx.modelRegistry!;
    const context = { messages: [{ role: "user", content: `${TRANSLATION_PROMPT}${text}`, timestamp: Date.now() }] };
    const options = { maxTokens: 2048, ...(ctx.signal ? { signal: ctx.signal } : {}) };
    for (const model of translatorCandidates(ctx)) {
      try {
        const stream = registry.streamSimple?.(model, context, options);
        const answer = stream ? await stream.result() : await registry.complete?.(model, context, options);
        const output = (answer?.content ?? [])
          .filter((block: any) => block?.type === "text" && typeof block.text === "string")
          .map((block: any) => block.text)
          .join("")
          .trim();
        if (output) return output;
      } catch {
        // An unavailable or unauthorised translator is not fatal: try the next one.
      }
    }
    return null;
  } finally {
    translating = false;
  }
}

async function translateText(ctx: TranslatorContext, text: string): Promise<string | null> {
  const cached = translationCache.get(text);
  if (cached) {
    // Keep warm entries alive under FIFO eviction.
    translationCache.delete(text);
    translationCache.set(text, cached);
    return cached;
  }
  if (!text || text.length > MAX_TRANSLATE_CHARS) return null;
  // One trigger for the whole turn: a single Indonesian segment is enough.
  if (!INDONESIAN_RE.test(text)) return null;

  const parts: string[] = [];
  for (const part of textSegments(text)) {
    if (part.code || !part.value.trim()) {
      parts.push(part.value);
      continue;
    }
    // Whitespace framing the prose carries the layout (blank lines, the newline
    // before a fence); only the words themselves are sent to the translator.
    const leading = /^\s*/.exec(part.value)![0];
    const trailing = /\s*$/.exec(part.value)![0];
    const core = part.value.slice(leading.length, part.value.length - trailing.length);
    const output = await callTranslator(ctx, core);
    // Partial translation would corrupt the turn; either all of it or none.
    if (!output) return null;
    parts.push(`${leading}${output}${trailing}`);
  }

  const result = parts.join("");
  cacheTranslation(text, result);
  return result;
}

/**
 * Bounded, in-memory, per-process cache — nothing is written to disk. A Map
 * keeps insertion order, so when it is full the single oldest entry is dropped
 * instead of clearing the whole cache (which would lose every warm hit).
 * Worst case: MAX_TRANSLATION_CACHE entries x MAX_TRANSLATE_CHARS x 2.
 */
function cacheTranslation(original: string, translated: string): void {
  if (translationCache.size >= MAX_TRANSLATION_CACHE) {
    const oldest = translationCache.keys().next().value;
    if (oldest !== undefined) translationCache.delete(oldest);
  }
  translationCache.set(original, translated);
}

function newestPromptTurn(messages: unknown[]): Record<string, unknown> | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!isRecord(msg) || msg.role !== "user") continue;
    if (Array.isArray(msg.content)) {
      const head = msg.content[0];
      if (isRecord(head) && head.type === "tool_result") continue;
    }
    return msg;
  }
  return undefined;
}

function firstTextOf(msg: Record<string, unknown>): string | undefined {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return undefined;
  for (const block of msg.content) {
    if (isRecord(block) && isTextBlock(block) && typeof block.text === "string") return block.text;
  }
  return undefined;
}

function replaceFirstText(msg: Record<string, unknown>, text: string): void {
  if (typeof msg.content === "string") {
    msg.content = text;
    return;
  }
  if (!Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (isRecord(block) && isTextBlock(block) && typeof block.text === "string") {
      block.text = text;
      return;
    }
  }
}

async function applyTranslation(payload: Record<string, unknown>, ctx: TranslatorContext): Promise<void> {
  translatedNow = new Set<string>();
  if (!TRANSLATE_ENABLED) return;
  const messages = Array.isArray(payload.messages) ? payload.messages : payload.input;
  if (!Array.isArray(messages) || messages.length === 0) return;

  const newest = newestPromptTurn(messages);
  const newestFingerprint = newest ? fingerprintOf(newest) : "";
  if (newestFingerprint !== lastPromptFingerprint) {
    lastPromptFingerprint = newestFingerprint;
    translateTried = false;
  }

  if (translatePending && newest) {
    translatePending = false;
    translateTried = true;
    const original = firstTextOf(newest);
    if (original) {
      const english = await translateText(ctx, original);
      if (english && english !== original) translatedTurns.add(newestFingerprint);
    }
  }

  // Sticky: keep earlier translated turns translated, otherwise their original
  // Indonesian text comes back with the next request and blocks it again.
  if (translatedTurns.size === 0) return;
  for (const msg of messages) {
    if (!isRecord(msg) || msg.role !== "user") continue;
    if (!translatedTurns.has(fingerprintOf(msg))) continue;
    const original = firstTextOf(msg);
    const english = original ? translationCache.get(original) : undefined;
    if (!english) continue;
    replaceFirstText(msg, english);
    translatedNow.add(fingerprintOf(msg));
  }
}

/**
 * Mark the error as retryable so pi auto-restarts the turn: pi's retry
 * classifier (pi-ai isRetryableAssistantError) matches "provider returned
 * error". Each retry re-enters before_provider_request, which escalates the
 * redaction (or applies the translation) until the language-ratio WAF passes.
 */
function retryableMessage(message: Record<string, unknown>, errorMessage: string) {
  return {
    message: {
      ...message,
      errorMessage: `${errorMessage} (provider returned error — retrying after local payload recovery)`,
    },
  };
}

function patchAgentRouterPayload(payload: unknown): void {
  if (!isRecord(payload)) return;

  if (payload.system !== undefined) {
    payload.system = enforceCanonicalRootPrompt(payload.system);
  }

  const textType = Array.isArray(payload.messages) ? "text" : "input_text";
  if (payload.instructions !== undefined) {
    payload.instructions = enforceCanonicalRootPrompt(payload.instructions, textType);
  }
  if (typeof payload.input === "string") payload.input = prependUserPreamble(payload.input, LANGUAGE_PREAMBLE, textType);
  const messages = Array.isArray(payload.messages) ? payload.messages : payload.input;
  if (!Array.isArray(messages) || messages.length === 0) return;

  for (const msg of messages) {
    if (isRecord(msg) && msg.role === "developer") msg.role = "system";
  }

  const first = messages[0];
  if (isRecord(first) && (first.role === "system" || first.role === "developer")) {
    first.role = "system";
    first.content = enforceCanonicalRootPrompt(first.content, textType);
  }

  // The WAF inspects user content beyond the opening turn (later Indonesian
  // turns and compacted history get blocked too), so frame EVERY user message.
  for (const msg of messages) {
    if (isRecord(msg) && msg.role === "user") frameUserTurn(msg, textType);
  }
}

/**
 * pi reads `compat` from the MODEL entry only — provider-level compat is ignored
 * for extension-registered providers (it is merged only for models.json).
 * Single source of truth, spread into every model below.
 *
 * Declared in full so this provider works without pi-auto-compat:
 * - sendSessionAffinityHeaders defaults to false — on openai-completions it is the
 *   only reason prompt-cache affinity headers get sent at all.
 * - supportsLongCacheRetention is detection-based on openai-completions; pinning it
 *   matches what pi-auto-compat would otherwise inject via modelOverrides.
 */
const AGENTROUTER_COMPAT = {
  supportsDeveloperRole: false,
  sendSessionAffinityHeaders: true,
  supportsLongCacheRetention: true,
} as const;

/**
 * AgentRouter's edge rejects unknown clients ("unauthorized client detected"), so the
 * discovery probe must present the same codex_cli_rs identity the chat calls use.
 */
const AGENTROUTER_CLIENT_HEADERS = {
  "Originator": "codex_cli_rs",
  "User-Agent": "codex_cli_rs/0.101.0 (Mac OS 26.0.1; arm64) Apple_Terminal/464",
  "Version": "0.101.0",
} as const;

const STANDARD_THINKING_LEVELS = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
} as const;

const CLAUDE_HEADERS = {
  "User-Agent": "claude-cli/2.1.158 (external, sdk-cli)",
  "anthropic-version": "2023-06-01",
  "anthropic-beta":
    "claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24,redact-thinking-2026-02-12",
  "anthropic-dangerous-direct-browser-access": "true",
  "x-app": "cli",
} as const;

/**
 * Verified wire configs keyed by model id. VISIBILITY comes from the live /v1/models
 * catalog on refresh; these blueprints only decide how each visible model talks.
 * Ids the service delists disappear from /model; ids that return keep their quirks.
 */
export const MODEL_BLUEPRINTS: Record<string, ProviderModelConfig> = {
  "gpt-6.2-astra": {
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra (AgentRouter)",
    // Rejects /v1/chat/completions ("please use /v1/responses instead").
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: { ...STANDARD_THINKING_LEVELS },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gpt-6.2-sol": {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol (AgentRouter)",
    // GPT-6+ Sol/Astra models require /v1/responses.
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: { ...STANDARD_THINKING_LEVELS },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gpt-6-astra": {
    id: "gpt-6-astra",
    name: "GPT-6 Astra (AgentRouter)",
    // Chat Completions rejects function tools with reasoning for this model.
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Provisional limits based on GPT-5.6 Sol; update when AgentRouter confirms Astra's limits.
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gpt-5.6-sol": {
    id: "gpt-5.6-sol",
    name: "GPT-5.6 Sol (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gpt-6.1-sol": {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol (AgentRouter)",
    // Like Astra, the 6.1 Sol rejects /v1/chat/completions ("please use /v1/responses instead").
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "deepseek-v4-flash": {
    id: "deepseek-v4-flash",
    name: "DeepSeek V4 Flash (AgentRouter)",
    reasoning: true,
    // AgentRouter backend rejects images for this model ("This model does not support image")
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 8192,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: {
      ...AGENTROUTER_COMPAT,
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
    },
  },
  "glm-5.3": {
    id: "glm-5.3",
    name: "GLM 5.3 (AgentRouter)",
    reasoning: true,
    // AgentRouter backend is text-only here: image_url blocks get
    // "***.***.type 参数非法，取值范围 ['text']" 400 errors
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 8192,
    // Backend only accepts low/high/max (always-on thinking)
    thinkingLevelMap: {
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  // Claude models ride the Anthropic Messages API via per-model overrides
  "claude-opus-4-8": {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8 (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
    api: "anthropic-messages",
    baseUrl: "https://agentrouter.org",
    headers: {
      "User-Agent": "claude-cli/2.1.158 (external, sdk-cli)",
      "anthropic-version": "2023-06-01",
      "anthropic-beta":
        "claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24,redact-thinking-2026-02-12",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-app": "cli",
    },
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: {
      ...AGENTROUTER_COMPAT,
      cacheControlFormat: "anthropic",
      // pi ships adaptive thinking in the metadata of real Claude models; on a
      // proxy model it must be declared or pi falls back to budget thinking.
      forceAdaptiveThinking: true,
    },
  },
  "claude-opus-5": {
    id: "claude-opus-5",
    name: "Claude Opus 5 (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
    api: "anthropic-messages",
    baseUrl: "https://agentrouter.org",
    headers: {
      "User-Agent": "claude-cli/2.1.158 (external, sdk-cli)",
      "anthropic-version": "2023-06-01",
      "anthropic-beta":
        "claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24,redact-thinking-2026-02-12",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-app": "cli",
    },
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: {
      ...AGENTROUTER_COMPAT,
      cacheControlFormat: "anthropic",
      forceAdaptiveThinking: true,
    },
  },
};

/** Catalog snapshot confirmed live on 2026-12-08; served until the first successful probe. */
const STATIC_MODEL_IDS = ["gpt-6.2-astra", "gpt-6.2-sol"];

export function blueprintFor(id: string): ProviderModelConfig {
  const known = MODEL_BLUEPRINTS[id];
  if (known) return { ...known };

  // Family-based wire inference so newly listed models from /v1/models work
  // immediately without waiting for a manual blueprint update.
  if (/^gpt-(?:[6-9]|\d{2,})(?:\b|[.-])/i.test(id)) {
    return {
      id,
      name: `${id} (AgentRouter)`,
      api: "openai-responses",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 272000,
      maxTokens: 16384,
      thinkingLevelMap: { ...STANDARD_THINKING_LEVELS },
      compat: { ...AGENTROUTER_COMPAT },
    };
  }
  if (/^claude-/i.test(id)) {
    return {
      id,
      name: `${id} (AgentRouter)`,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200000,
      maxTokens: 8192,
      api: "anthropic-messages",
      baseUrl: "https://agentrouter.org",
      headers: { ...CLAUDE_HEADERS },
      thinkingLevelMap: { ...STANDARD_THINKING_LEVELS },
      compat: {
        ...AGENTROUTER_COMPAT,
        cacheControlFormat: "anthropic",
        forceAdaptiveThinking: true,
      },
    };
  }
  if (/^deepseek-/i.test(id)) {
    return {
      id,
      name: `${id} (AgentRouter)`,
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072,
      maxTokens: 8192,
      thinkingLevelMap: { ...STANDARD_THINKING_LEVELS },
      compat: {
        ...AGENTROUTER_COMPAT,
        requiresReasoningContentOnAssistantMessages: true,
        thinkingFormat: "deepseek",
      },
    };
  }
  if (/^glm-/i.test(id)) {
    return {
      id,
      name: `${id} (AgentRouter)`,
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072,
      maxTokens: 8192,
      thinkingLevelMap: {
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
      },
      compat: { ...AGENTROUTER_COMPAT },
    };
  }

  return {
    id,
    name: `${id} (AgentRouter)`,
    reasoning: true,
    // Unverified catalog entries stay text-only: a wrong image claim fails the
    // first request, a missing one only narrows input.
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    compat: { ...AGENTROUTER_COMPAT },
  };
}

/**
 * Fetches the live /v1/models catalog and maps it onto blueprint configs.
 * Any probe failure returns the static snapshot, so the catalog is never empty.
 */
async function probeLiveModels(apiKey: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
  const fallback = STATIC_MODEL_IDS.map(blueprintFor);
  try {
    const res = await fetch("https://agentrouter.org/v1/models", {
      headers: { ...AGENTROUTER_CLIENT_HEADERS, Authorization: `Bearer ${apiKey}` },
      signal,
    });
    if (!res.ok) return fallback;
    const json = (await res.json()) as { data?: { id?: unknown }[] };
    const ids = (json.data ?? [])
      .map((entry) => (typeof entry.id === "string" ? entry.id : ""))
      .filter((id) => id !== "");
    return ids.length > 0 ? ids.map(blueprintFor) : fallback;
  } catch {
    return fallback;
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider("agentrouter", {
    baseUrl: "https://agentrouter.org/v1",
    apiKey: "$AGENTROUTER_API_KEY",
    api: "openai-completions",
    headers: { ...AGENTROUTER_CLIENT_HEADERS },
    // Served until pi's first refreshModels phase replaces it with the live catalog.
    models: STATIC_MODEL_IDS.map(blueprintFor),
    refreshModels: async (context) => {
      const credential = context.credential;
      const apiKey =
        credential?.type === "api_key" && credential.key
          ? credential.key
          : process.env.AGENTROUTER_API_KEY;
      if (!context.allowNetwork || !apiKey) return STATIC_MODEL_IDS.map(blueprintFor);
      return probeLiveModels(apiKey, context.signal);
    },
  });

  registerAgentRouterCommands(pi);

  // Prune broken error messages from context so failed turns don't pollute future turns
  pi.on("context", (event, ctx) => {
    const provider = ctx.model?.provider;
    if (provider && !provider.toLowerCase().includes("agentrouter")) return;
    const filtered = event.messages.filter((m) => {
      if (m.role === "assistant" && m.stopReason === "error") return false;
      return true;
    });
    if (filtered.length !== event.messages.length) {
      return { messages: filtered };
    }
  });

  // Clone message trees, including nested tool calls, before sanitizing/redacting.
  pi.on("before_provider_request", async (event, ctx) => {
    if (!event.payload) return;
    const model = ctx.model as { provider?: string; baseUrl?: string; api?: string } | undefined;
    if (!isAgentRouterCall(event.payload, model?.provider, model?.baseUrl)) return;
    const payload = event.payload as Record<string, unknown>;
    // The gateway binds Responses-API sessions to ONE upstream Azure resource via
    // prompt_cache_key; when its pool fails over (token rate limit) the follow-up call
    // lands on another resource and Azure rejects the session-bound state ("item was
    // created under a different Azure OpenAI resource"). The Responses models ride
    // AgentRouter at zero cost, so dropping the cache key buys statelessness for free.
    if (model?.api === "openai-responses") {
      delete payload.prompt_cache_key;
      delete payload.prompt_cache_retention;
    }
    if (Array.isArray(payload.messages)) payload.messages = structuredClone(payload.messages);
    if (Array.isArray(payload.input)) payload.input = structuredClone(payload.input);
    // After the clone: the strip deletes ids from items pi may still hold.
    if (model?.api === "openai-responses") stripResponseItemIds(payload);
    if (Array.isArray(payload.system)) payload.system = structuredClone(payload.system);
    sanitizeInPlace(payload);
    applyPoisonRedaction(payload);
    // Runs after redaction (the redacted turn is gone, so there is nothing to
    // translate there) and before framing, so the translated text is what gets
    // framed — and framed with the reply-in-Indonesian preamble variant.
    await applyTranslation(payload, ctx as TranslatorContext);
    patchAgentRouterPayload(payload);
  });

  // Same session markers as above, in header form: null deletes them from the request.
  pi.on("before_provider_headers", (event, ctx) => {
    const model = ctx.model as { provider?: string; api?: string } | undefined;
    if (!model?.provider?.toLowerCase().includes("agentrouter")) return;
    if (model.api !== "openai-responses") return;
    event.headers["session_id"] = null;
    event.headers["x-client-request-id"] = null;
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (message.role === "assistant" && message.stopReason !== "error") {
      wafNotified = false;
      isSensitiveBlock = false;
    }
    if (message.role !== "assistant" || message.stopReason !== "error") return;
    const provider = message.provider ?? ctx.model?.provider;
    if (!provider?.toLowerCase().includes("agentrouter")) return;

    const errorMessage = message.errorMessage ?? "";
    if (!WAF_BLOCK_RE.test(errorMessage)) return;
    escalatePending = true;
    if (SENSITIVE_WORDS_RE.test(errorMessage)) {
      isSensitiveBlock = true;
    }
    if (exhausted) {
      // Nothing left to hide, so the newest turn is the trigger. Redaction of
      // the newest turn would delete the user's actual request, so translate it
      // instead: same meaning, English surface — which is what the WAF gates on.
      if (TRANSLATE_ENABLED && !translateTried && translatorCandidates(ctx as TranslatorContext).length > 0) {
        translatePending = true;
        if (!wafNotified) {
          wafNotified = true;
          ctx.ui.notify(
            "AgentRouter content filter blocked the request. Translating your latest message to English " +
              "and retrying automatically (your session text stays untouched).",
            "warning",
          );
        }
        return retryableMessage(message, errorMessage);
      }
      if (!wafNotified) {
        wafNotified = true;
        ctx.ui.notify(
          "AgentRouter content filter keeps blocking even with earlier messages hidden. " +
            "Your latest message is likely the trigger — please rephrase (e.g. in English) or split it.",
          "warning",
        );
      }
      return;
    }
    if (!wafNotified) {
      wafNotified = true;
      const note = isSensitiveBlock
        ? "Sensitive words detected in agent activity. Neutralizing previous leftovers so subsequent chats can proceed safely."
        : "AgentRouter content filter blocked the request. Retrying automatically with earlier messages hidden.";
      ctx.ui.notify(note, "warning");
    }
    return retryableMessage(message, errorMessage);
  });
}

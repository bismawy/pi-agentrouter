# Changelog

## [1.8.1] - 2026-12-08

### Fixed
- Republished package as `1.8.1` after the npm registry got stuck during the `1.8.0` publish (tarball uploaded but package metadata failed to index, causing `ETARGET` on install). No code changes since `1.8.0`.

## [1.8.0] - 2026-12-08

### Fixed
- Added `gpt-6.2-astra` and `gpt-6.2-sol` to `MODEL_BLUEPRINTS` with `api: "openai-responses"` and updated `STATIC_MODEL_IDS` to the current live catalog (`gpt-6.2-astra`, `gpt-6.2-sol`). This fixes `400 Model gpt-6.2-astra does not support /v1/chat/completions, please use /v1/responses instead`.

### Changed
- `blueprintFor` now infers the wire protocol and defaults by model family (`gpt-6+` uses `openai-responses`, `claude-*` uses `anthropic-messages`, `deepseek-*` uses DeepSeek reasoning format, `glm-*` uses GLM thinking levels) so new models discovered from `/v1/models` work without manual blueprint updates.

## [1.7.1] - 2026-11-11

### Fixed
- Responses-API calls (`gpt-6-astra`, `gpt-6.1-sol`) no longer replay item ids that Azure resolves against the resource that created them. A pooled failover served the follow-up call from another upstream resource and answered `400 The requested item was created under a different Azure OpenAI resource`. Measured on the live gateway: a reasoning item replayed with its `rs_` id failed 4 of 12 attempts after a burst, and the same item with the id removed passed 12 of 12. Payloads now drop every item `id` (plus `item_reference` pointers) and keep the item bodies, so reasoning continuity and tool `call_id` pairs survive. Completions models are unaffected.

## [1.7.0] - 2026-10-24

### Fixed
- Responses-API calls (`gpt-6.1-sol`, `gpt-6-astra`) no longer send session markers (`prompt_cache_key`, `prompt_cache_retention`, `session_id`, `x-client-request-id`). The gateway binds Responses sessions to one upstream Azure resource; after a pool failover (token rate limit) that binding produced Azure's "item was created under a different Azure OpenAI resource" 400. Stateless requests survive failovers. Completions models keep their cache affinity.
- `gpt-6.1-sol` rides the OpenAI Responses API: the backend rejects `/v1/chat/completions` for it ("please use /v1/responses instead"), so its blueprint and the status-probe target now declare `openai-responses` like `gpt-6-astra` (verified live with a 200 on `/v1/responses`).

### Changed
- The rounded-box border now follows the session's thinking level: `borderPainter` paints the theme's `thinking*` slot from `ctx.thinkingLevel` (pi-arnative's own `renderScreen` rule), with `dim` as the theme-level fallback. The soft accent tier stays on the chosen row and never paints the frame. All three screens (status, usage, menu) receive the level.
- `/agentrouter` screens rebuilt on the arnative design system (per the `/arnative-pi` skill): status and usage render inside the rounded box (`╭ ╮ ╰ ╯`, one content row per line, soft-accent border derived from the theme), status rows follow `Label · STATUS | detail` with one aligned divider column, the root menu is a custom list picker (accent `→` marker, soft-tier bold label, dim dividers and `[↑↓] Move  [Enter] Choose  [Esc] Cancel` legend) instead of `ctx.ui.select`, and every keybind is bracketed and dim. Headless/RPC paths keep the plain text and `select` fallbacks.
- Live model catalog discovery: `refreshModels` probes `GET /v1/models` with the stored key (codex_cli_rs client headers) on every pi model refresh (startup and right after `/login`), so `/model` always mirrors what the AgentRouter account actually lists. New users no longer add model ids by hand.
- Unknown catalog ids register with a conservative text-only default (Sol-style limits, session-affinity compat); verified per-model wire configs live on in `MODEL_BLUEPRINTS` and reattach automatically when a retired id is relisted.
- `package.json` `description` now leads with the README tagline ("Unified frontier models. Self-healing WAF recovery. Zero workflow interruption.") followed by the capability summary, per the `/arnative-pi` manifest standard (pi.dev/packages renders this field verbatim as the package card description).
- Static registration is now a snapshot of the live catalog (`gpt-6-astra`, `gpt-5.6-sol`, `gpt-6.1-sol`) served only until the first probe; the four delisted ids (`claude-opus-4-8`, `claude-opus-5`, `deepseek-v4-flash`, `glm-5.3`) are no longer registered by default.
- `/agentrouter status` derives its probe targets from the live model registry instead of the static list; `/agentrouter usage` accepts session model ids from the live catalog on top of the historical set.

## [1.6.2] - 2026-09-30

### Fixed
- Fixed missing banner on pi.dev package page by syncing manifest `image` property to `assets/banner.webp`.

### Changed
- Added `"pi"` to package keywords in `package.json` for discoverability compliance.

---

## [1.6.1] - 2026-09-28

### Added
- Interactive TUI menu for bare `/agentrouter` command (`pi-agentrouter · Menu`) with selector options for Status and Usage.
- Added `dev` script (`pi -e ./index.ts`) in `package.json` for local live testing.

### Changed
- Refreshed README presentation layout, badge aesthetics, and structure to match the standard `arnative-pi` specification.
- Standardized README tagline (`Unified frontier models. Self-healing WAF recovery. Zero workflow interruption.`) and `package.json` description.
- Standardized full-width responsive banner image (`assets/banner.webp`).
- Registered `LICENSE` and `README.md` in `package.json` `"files"` packaging list.
- Updated AgentRouter public links in README and extension docs to canonical referral registration URL (`https://agentrouter.org/register?aff=CKdn`).

---

## [1.6.0] - 2026-09-22

### Changed
- The two account commands are now one command with subcommands matching the `/jev-eye` pattern: `/agentrouter status` and `/agentrouter usage`.

### Added
- Interactive TUI panels for `/agentrouter status` and `/agentrouter usage` matching the `/vision-watcher` design with `DynamicBorder` and contextual status colors.
- Default `/agentrouter` menu notice in English with direct links to issues and referral registration.

---

## [1.5.0] - 2026-09-22

### Added
- **Stage 3 WAF recovery: translate the newest turn.** When older history cannot unblock the WAF, the latest turn is automatically translated into English without deleting the request.
- **Translator backend on user's own providers.** A cheap model is picked through `ctx.modelRegistry`, preferring flash/lite models on user OAuth providers.
- **Sticky in-memory translation cache.** Translated turns stay English for the rest of the session.
- **Reply language preservation.** Translated turns are framed with a reply-in-Indonesian preamble variant.

### Changed
- Retry budget stops once a translation has been attempted and the turn is blocked again.
- User-turn framing is idempotent across preamble variants.

### Fixed
- The first message of a session no longer dies on `400 content-blocked` with no recovery path.

---

## [1.4.2] - 2026-09-12

### Added
- `/agentrouter status`: live per-model quota probe against each model endpoint using pricing cached for 24h.
- `/agentrouter usage`: monthly billing total plus per-model token and cost breakdown aggregated from local pi sessions.

---

## [1.4.1] - 2026-09-12

### Fixed
- `supportsLongCacheRetention` and `forceAdaptiveThinking` declared on the extension itself.

---

## [1.4.0] - 2026-09-12

### Added
- GPT-6 Astra via OpenAI Responses API.

### Fixed
- Declare session-affinity compat per model.

---

## [1.3.0] - 2026-09-07

### Fixed
- `400 content-blocked` from custom instructions preceding the canonical system-prompt header: the header is forced to byte 0 and all older user turns are redacted in one shot.

---

## [1.2.2] - 2026-08-29

### Fixed
- WAF errors are marked retryable so pi restarts the turn automatically, escalating history redaction between attempts.

---

## [1.0.1] - 2026-08-21

### Added
- Initial standalone release of `pi-agentrouter`: Sol, Claude Opus, DeepSeek, and GLM routing under one `agentrouter/` namespace, payload sanitization, and language framing.

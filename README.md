# pi-image-core

Shared core for the `pi-*-image` extensions (`pi-venice-image`,
`pi-openrouter-image`, `pi-openai-codex-image`, `pi-local-image`).

Before this package existed, each extension copy-pasted the same plumbing —
upload persistence, the `~/.config/acb/image-model` override file, retrying
image-API fetch, model resolution, and (worst) `pi-local-image` *mirrored*
the Venice / OpenRouter / Codex model catalogs and HTTP calls so it could
route `/imggen` to any backend "without a fragile cross-extension import".

`pi-image-core` is that shared import. It is loaded by pi via jiti exactly
like the extensions themselves (no build step — `.ts` source all the way
down), and each extension depends on it via a `file:../pi-image-core`
dependency (symlinked into its `node_modules` on `npm install`).

## What lives here

| module | holds |
|---|---|
| `persist` | bounded/atomic upload persistence, per-image limits, and cross-process enforcement of ACB's aggregate storage quota |
| `override` | the shared override file + source-tag helpers (`tag`/`untag`/`imageModelSource`), legacy migration |
| `resolve` | parameterized `resolveModel({ ownPrefix, envVar, defaultModel })` |
| `retry` | `sleep`, `withTimeout`, `retriesFromEnv`, and a generic retrying `callImageApi` (retry policy below) |
| `backends` | the Venice / OpenRouter / OpenAI Codex HTTP wrappers (`callVeniceImage`, …), each over `callImageApi` |
| `catalogs` | the Venice / OpenRouter / Codex / Local model lists, `is*Model` classifiers and `parseImageModelRef` / `formatImageModelRef` |
| `auth` | `getVeniceKey` and `getOpenRouterKey` (env, then Pi's `auth.json`), `getOpenAICodexAuth` (Pi's `openai-codex` login, falling back to the existing Codex CLI login; refreshes in the original store under Pi's own `proper-lockfile` lock without duplicating rotating tokens) |
| `util` | `formatCost`, `extFromMediaType`, `extFromOutputFormat`, `resolveInputImageUrl`, `sniffMimeType` |

Each extension keeps only its provider-specific bits: the endpoint URL,
the response type, and a thin call wrapper.

When `AGENTCHATBOX_MAX_UPLOAD_STORAGE_BYTES` is present, each writer first
creates a unique mode-`0600` sparse reservation in `ACB_UPLOADS_DIR`, then
counts every published file and browser/extension reservation. Because claims
exist before scanning, independently running Pi and HTTP processes cannot both
admit past the aggregate quota; a conservative tie can reject both rather than
overrun it. Dead claims are reclaimed by owner-PID liveness without deleting a
replacement writer's unique claim. An image is rejected before decoding if it
would cross the quota. Output is written to a hidden staging file, synced, and
atomically renamed before its reservation is removed. Outside ACB, the
aggregate limit is disabled unless explicitly configured. The decoded
per-image default is 25 MiB and can be changed through `PI_IMAGE_MAX_BYTES`.

## Model identity: provider + id

A bare model id does not identify a provider: `gpt-image-2` is in both the
Venice and the OpenAI Codex catalogues. Carry `{ source, modelId }`
(`parseImageModelRef` / `formatImageModelRef`; the override file stores
`<source>/<id>`). `imageModelSourceFor` is only a fallback for legacy untagged
values; an ambiguous bare id resolves to `venice` (the pre-tagging default).

## Retry policy

The image POSTs are paid and not idempotent, so `callImageApi` replays only
statuses where the provider refused *before* generating: **429 and 503**.
500/502/504 are surfaced, not replayed (the upstream may have accepted and
billed the job before the gateway failed). Network errors and caller aborts are
never retried. `VENICE_IMAGE_MAX_RETRIES`, `OPENROUTER_IMAGE_MAX_RETRIES` and
`OPENAI_CODEX_IMAGE_MAX_RETRIES` are read per call (default `2`; `0` means a
single attempt).

ACB's `venice-key-pool` patches global `fetch` so that one call already tries
every pooled key on 401/402/403/429. A 429 that reaches `callVeniceImage` means
every key refused, so Venice retries are switched off while the pool's fetch
patch (`Symbol.for("acb.veniceKeyPool.fetch")`) is installed; otherwise they
would multiply (retries × keys).

## Auth locking

`auth.json` refreshes take the same lock as Pi's `AuthStorage`
(`proper-lockfile` on the resolved file, 30 s stale; `proper-lockfile` is pinned
to Pi's version) and rewrite the file in place under it, so Pi and these
extensions exclude each other during rotating refresh-token updates.

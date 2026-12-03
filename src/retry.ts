/**
 * Retry primitives for image-API calls.
 *
 * `sleep` + `withTimeout` were byte-for-byte identical in all four
 * extensions; `callImageApi` collapses the near-identical cloud
 * timeout + retry-on-429/5xx POST loops (callVeniceImage /
 * callOpenRouterImage / callOpenAICodexImage) into one helper:
 *
 *   - caller abort (signal) always propagates immediately, including
 *     mid-backoff
 *   - a hard per-attempt timeout via AbortSignal.timeout, combined with the
 *     caller's signal via AbortSignal.any
 *   - retries ONLY statuses where the provider refused before generating
 *     (default 429 + 503) with exponential backoff (500ms → 1s → 2s, …).
 *     500/502/504 are ambiguous (the upstream may have accepted and billed the
 *     job before the gateway failed), and these POSTs are paid and not
 *     idempotent, so they are surfaced instead of replayed. Same rule as
 *     pi-venice-video's queue POST.
 *   - network errors are NOT retried (a hang retried is still a hang)
 *   - `maxRetries` of 0 means exactly one attempt
 *
 * Interaction with ACB's venice-key-pool: that extension patches global
 * `fetch` so ONE call already tries every pooled key on 401/402/403/429. A 429
 * that reaches this loop means every key refused, so retrying would re-walk the
 * whole pool (retries × keys requests). `callVeniceImage` therefore disables
 * retries when the pool's fetch patch is installed (see `retriesFor`).
 */

/** Statuses retried by default: rate-limit and "unavailable", never ambiguous 500/502/504. */
export const DEFAULT_RETRY_STATUSES: readonly number[] = [429, 503];

/**
 * Read a retry count from an env var at CALL time. Unset/blank/garbage falls
 * back to `defaultValue`; `0` is valid and means "no retries"; negatives clamp to 0.
 */
export function retriesFromEnv(envVar: string, defaultValue = 2): number {
	const raw = process.env[envVar]?.trim();
	if (!raw) return defaultValue;
	const n = Number(raw);
	return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : defaultValue;
}

/** Marker ACB's venice-key-pool sets on the fetch it installs. */
const VENICE_KEY_POOL_MARKER = Symbol.for("acb.veniceKeyPool.fetch");

/** True when ACB's venice-key-pool wraps global fetch (it already fails over across keys). */
export function veniceKeyPoolActive(): boolean {
	return (globalThis.fetch as unknown as Record<symbol, unknown>)[VENICE_KEY_POOL_MARKER] === true;
}

/** Sleep that aborts early if the caller signal fires, so cancelling a
 *  backoff wait between retries doesn't stall for the full delay. */
export function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const t = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				reject(new Error("aborted"));
			},
			{ once: true },
		);
	});
}

/** Combine the caller's abort signal (user/agent cancel) with a hard
 *  per-attempt timeout into one signal. Node ≥ 20.3 provides AbortSignal.any. */
export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const parts: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
	if (signal) parts.push(signal);
	return AbortSignal.any(parts);
}

export interface CallImageApiOptions {
	url: string;
	headers?: Record<string, string>;
	body: Record<string, unknown>;
	signal: AbortSignal | undefined;
	timeoutMs: number;
	maxRetries: number;
	/** HTTP statuses worth replaying. Default `DEFAULT_RETRY_STATUSES`. */
	retryStatuses?: readonly number[];
	/** Turn a non-OK response body into a human-readable error message. */
	extractError: (body: unknown, status: number) => string;
	/** Label for the thrown network-error message, e.g. "Venice image". */
	label: string;
}

/**
 * POST one image-generation request with timeout + retry. Returns the parsed
 * JSON body (typed by the caller). Throws on a non-retryable failure or after
 * exhausting retries. Caller aborts always propagate.
 */
export async function callImageApi<T>(opts: CallImageApiOptions): Promise<T> {
	const {
		url,
		headers,
		body,
		signal,
		timeoutMs,
		maxRetries,
		retryStatuses = DEFAULT_RETRY_STATUSES,
		extractError,
		label,
	} = opts;

	let lastError: Error | undefined;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		let res: Response;
		try {
			res = await fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body: JSON.stringify(body),
				signal: withTimeout(signal, timeoutMs),
			});
		} catch (err) {
			// Caller cancel propagates as-is; network/timeout errors surface
			// immediately without retry.
			if (signal?.aborted) throw err;
			throw new Error(
				`${label} request failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		if (res.ok) return (await res.json()) as T;

		const text = await res.text().catch(() => "");
		let parsed: unknown = text;
		try {
			parsed = text.length > 0 ? JSON.parse(text) : undefined;
		} catch {
			/* keep as raw text */
		}
		lastError = new Error(extractError(parsed, res.status));
		if (retryStatuses.includes(res.status) && attempt < maxRetries) {
			await sleep(500 * 2 ** attempt, signal);
			continue;
		}
		throw lastError;
	}
	throw lastError ?? new Error(`${label} request failed`);
}

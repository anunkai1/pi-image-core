/**
 * Provider auth / API-key resolution.
 *
 * Each backend resolved its key its own way; this is the shared home.
 * All read at CALL time (not module load) so env changes between sessions
 * / systemd restarts are picked up.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";

/**
 * Read the Venice API key at call time: $VENICE_API_KEY first (ACB injects
 * it), then ~/.pi/agent/auth.json's `venice` entry — the same lookup order as
 * getOpenRouterKey and where standalone pi keeps provider keys. Undefined if
 * neither is set.
 */
export function getVeniceKey(): string | undefined {
	const env = process.env.VENICE_API_KEY?.trim();
	if (env && env.length > 0) return env;
	return readAuthEntry("venice");
}

/**
 * Read the OpenRouter API key. Tries $OPENROUTER_API_KEY env (ACB injects
 * this) first, then ~/.pi/agent/auth.json's `openrouter` entry (where
 * standalone pi keeps provider keys). Returns undefined if neither is set.
 */
export function getOpenRouterKey(): string | undefined {
	const env = process.env.OPENROUTER_API_KEY?.trim();
	if (env && env.length > 0) return env;
	const fromAuth = readAuthEntry("openrouter");
	if (fromAuth) return fromAuth;
	return undefined;
}

// ── OpenAI Codex / ChatGPT OAuth ──────────────────────────────────

/** Upstream Codex OAuth client id + token endpoint (for refresh). */
export const OPENAI_CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OPENAI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

export interface OpenAICodexAuth {
	access: string;
	refresh?: string;
	expires?: number;
	accountId?: string;
}

/** Path to pi's auth store (~/.pi/agent/auth.json — a symlink into the
 *  central secrets store on server2). */
export function authFilePath(): string {
	return join(process.env.HOME ?? homedir(), ".pi", "agent", "auth.json");
}

/**
 * Resolve a pi `api_key` value the way pi's AuthStorage does for the forms we
 * can honour without a shell: a literal, or a whole-value `$NAME` / `${NAME}`
 * environment reference. A `!command` value is not executed here (undefined).
 */
function resolveKeyValue(raw: string): string | undefined {
	const value = raw.trim();
	if (value.length === 0 || value.startsWith("!")) return undefined;
	const ref = value.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/);
	if (ref) return process.env[ref[1] ?? ref[2]]?.trim() || undefined;
	return value;
}

/** Read one provider's `key` (or bare string) out of auth.json, or undefined. */
function readAuthEntry(provider: string): string | undefined {
	try {
		const file = authFilePath();
		if (!existsSync(file)) return undefined;
		const auth = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		const entry = auth[provider];
		if (typeof entry === "string") return resolveKeyValue(entry);
		const key = (entry as { key?: unknown } | undefined)?.key;
		return typeof key === "string" ? resolveKeyValue(key) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Resolve/refresh the Codex OAuth token. Refreshes when expiry is within 60s.
 * Persists refreshed access/refresh/expires back to auth.json (the same file
 * pi uses) so future sessions benefit. Returns undefined if no token is
 * configured in either pi or the Codex CLI's original auth store.
 */
export async function getOpenAICodexAuth(): Promise<OpenAICodexAuth | undefined> {
	const initial = codexEntry(readAuthFile());
	if (!initial) return getCodexCliAuth();
	if (!initial.refresh || (initial.expires ?? 0) > Date.now() + 60_000) return initial;

	// Refresh tokens rotate. Serialize the re-check + network refresh + merge
	// with the SAME lock pi's AuthStorage takes (proper-lockfile on auth.json),
	// so pi itself and every other process wait for each other. The second
	// waiter observes the first waiter's fresh token and avoids a duplicate,
	// now-invalid refresh.
	return withAuthFileLock(authFilePath(), async () => {
		const latest = codexEntry(readAuthFile());
		if (!latest) return undefined;
		if (!latest.refresh || (latest.expires ?? 0) > Date.now() + 60_000) return latest;

		const refreshed = await refreshOpenAICodexAuth(latest.refresh);
		// Re-read immediately before persistence and replace only openai-codex,
		// preserving provider keys another process may have added during fetch.
		const currentAuth = readAuthFile();
		if (!currentAuth) return { ...latest, ...refreshed };
		const currentEntry = currentAuth["openai-codex"] as Record<string, unknown> | undefined;
		// A writer that ignores the lock may have logged in / rotated meanwhile.
		// Never overwrite that newer credential with our older in-flight result.
		if (currentEntry?.refresh !== latest.refresh) return codexEntry(currentAuth);
		currentAuth["openai-codex"] = { ...currentEntry, ...refreshed };
		// pi writes auth.json in place (not rename) under this lock; do the same.
		writeAuthFile(currentAuth, authFilePath(), "in-place");
		return {
			access: refreshed.access,
			refresh: refreshed.refresh,
			expires: refreshed.expires,
			accountId: latest.accountId,
		};
	});
}

function codexEntry(auth: Record<string, unknown> | null): OpenAICodexAuth | undefined {
	const entry = auth?.["openai-codex"] as Record<string, unknown> | undefined;
	if (!entry || typeof entry.access !== "string" || entry.access.length === 0) return undefined;
	return {
		access: entry.access,
		refresh: typeof entry.refresh === "string" ? entry.refresh : undefined,
		expires: typeof entry.expires === "number" ? entry.expires : undefined,
		accountId: typeof entry.accountId === "string" ? entry.accountId : undefined,
	};
}

/** The Codex CLI owns a different JSON shape. Read its current credentials
 * on every call rather than copying rotating refresh tokens into pi's store. */
function codexCliAuthFilePath(): string {
	return join(process.env.CODEX_HOME ?? join(process.env.HOME ?? homedir(), ".codex"), "auth.json");
}

function codexCliEntry(auth: Record<string, unknown> | null): OpenAICodexAuth | undefined {
	// Never treat a Platform API-key login as a subscription login.
	if (auth?.auth_mode === "apikey") return undefined;
	const tokens = auth?.tokens as Record<string, unknown> | undefined;
	if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token) return undefined;
	let expires: number;
	try {
		const payload = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url").toString("utf8"));
		if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return undefined;
		expires = payload.exp * 1000;
	} catch {
		return undefined;
	}
	return {
		access: tokens.access_token,
		refresh: typeof tokens.refresh_token === "string" ? tokens.refresh_token : undefined,
		expires,
		accountId: typeof tokens.account_id === "string" ? tokens.account_id : undefined,
	};
}

async function getCodexCliAuth(): Promise<OpenAICodexAuth | undefined> {
	const file = codexCliAuthFilePath();
	const initial = codexCliEntry(readAuthFile(file));
	if (!initial) return undefined;
	if ((initial.expires ?? 0) > Date.now() + 60_000) return initial;
	if (!initial.refresh) throw new Error("Codex CLI login expired; run `codex login` again.");
	return withAuthFileLock(file, async () => {
		const latest = codexCliEntry(readAuthFile(file));
		if (!latest) return undefined;
		if ((latest.expires ?? 0) > Date.now() + 60_000) return latest;
		if (!latest.refresh) throw new Error("Codex CLI login expired; run `codex login` again.");
		const refreshed = await refreshOpenAICodexAuth(latest.refresh);
		const current = readAuthFile(file);
		if (!current) throw new Error("Codex CLI auth disappeared during refresh");
		// A CLI login/refresh may have replaced the credential during our fetch.
		// Do not overwrite that newer login with our older in-flight result.
		if ((current.tokens as Record<string, unknown> | undefined)?.refresh_token !== latest.refresh) {
			return codexCliEntry(current);
		}
		current.tokens = {
			...(current.tokens as Record<string, unknown>),
			access_token: refreshed.access,
			refresh_token: refreshed.refresh,
		};
		current.last_refresh = new Date().toISOString();
		writeAuthFile(current, file);
		return { ...refreshed, accountId: latest.accountId };
	});
}

function readAuthFile(file = authFilePath()): Record<string, unknown> | null {
	try {
		if (!existsSync(file)) return null;
		return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}

// Same parameters as pi's AuthStorage (auth-storage.js acquireLockAsync).
const AUTH_LOCK_STALE_MS = 30_000;
const AUTH_LOCK_WAIT_MS = 30_000;

/**
 * Run `fn` holding `proper-lockfile`'s lock on `file`. For pi's auth.json this
 * is exactly pi's own lock (`<resolved auth.json>.lock`, 30s stale), so pi and
 * this package exclude each other; pi-image-core pins the same
 * proper-lockfile version as pi. For the Codex CLI's file it serialises our
 * own processes.
 */
async function withAuthFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
	const deadline = Date.now() + AUTH_LOCK_WAIT_MS;
	let compromised: Error | undefined;
	let release: () => Promise<void>;
	while (true) {
		try {
			release = await lockfile.lock(file, {
				retries: 0,
				stale: AUTH_LOCK_STALE_MS,
				onCompromised: (error) => {
					compromised = error;
				},
			});
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline) {
				if ((error as NodeJS.ErrnoException).code === "ELOCKED") {
					throw new Error("timed out waiting for auth file lock");
				}
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 80));
		}
	}
	try {
		const result = await fn();
		if (compromised) throw compromised;
		return result;
	} finally {
		await release().catch(() => {});
	}
}

/**
 * auth.json is a symlink into the central secrets store on server2: resolve it
 * so a write never replaces that symlink with a local, less-protected copy.
 * `in-place` (pi's own protocol, used for pi's auth.json) rewrites the file
 * under the lock; `atomic` (default, Codex CLI file) renames a temp file.
 */
function writeAuthFile(
	auth: Record<string, unknown>,
	path = authFilePath(),
	mode: "atomic" | "in-place" = "atomic",
): void {
	const file = realpathSync(path);
	const body = `${JSON.stringify(auth, null, 2)}\n`;
	if (mode === "in-place") {
		writeFileSync(file, body, { encoding: "utf8", mode: 0o600 });
		return;
	}
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, file);
	} finally {
		rmSync(tmp, { force: true });
	}
}

async function refreshOpenAICodexAuth(
	refreshToken: string,
): Promise<{ access: string; refresh: string; expires: number }> {
	const res = await fetch(OPENAI_CODEX_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: OPENAI_CODEX_OAUTH_CLIENT_ID,
		}),
		// Bounded: this runs while holding the auth-file lock.
		signal: AbortSignal.timeout(20_000),
	});
	if (!res.ok) {
		throw new Error(`OpenAI Codex token refresh failed (${res.status}); reconnect the Codex login.`);
	}
	const json = (await res.json()) as Record<string, unknown>;
	if (
		typeof json.access_token !== "string" ||
		typeof json.refresh_token !== "string" ||
		typeof json.expires_in !== "number"
	) {
		throw new Error("OpenAI Codex token refresh response missing required fields");
	}
	return {
		access: json.access_token,
		refresh: json.refresh_token,
		expires: Date.now() + (json.expires_in as number) * 1000,
	};
}

export const FIVE_HOUR_WINDOW_SECONDS = 5 * 60 * 60;
export const WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60;
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const USAGE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

export interface UsageRemaining {
	fiveHour: number | null;
	weekly: number | null;
}

export interface ProviderModel {
	provider: string;
}

export interface SessionTokenTotals {
	input: number;
	output: number;
}

const EMPTY_USAGE: UsageRemaining = { fiveHour: null, weekly: null };

export function emptyUsage(): UsageRemaining {
	return { ...EMPTY_USAGE };
}

export function isUsageProvider(provider: string | undefined): boolean {
	return provider === "openai-codex" || provider === "openai";
}

/** The API reports consumed percentage; the footer displays allowance remaining. */
export function remainingPercent(usedPercent: unknown): number | null {
	if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
	return Math.max(0, Math.min(100, 100 - usedPercent));
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Select windows by their documented duration, not primary/secondary position. */
export function sumSessionTokenTotals(entries: readonly unknown[]): SessionTokenTotals {
	const totals: SessionTokenTotals = { input: 0, output: 0 };
	const add = (value: unknown): void => {
		const usage = record(value);
		if (typeof usage?.input === "number" && Number.isFinite(usage.input)) totals.input += usage.input;
		if (typeof usage?.output === "number" && Number.isFinite(usage.output)) totals.output += usage.output;
	};

	for (const entryValue of entries) {
		const entry = record(entryValue);
		if (entry?.type === "usage") {
			add(entry.usage);
		} else if (entry?.type === "message") {
			const message = record(entry.message);
			if (message?.role === "assistant") add(message.usage);
			else if (message?.role === "toolResult" && message.usage) add(message.usage);
		} else if ((entry?.type === "compaction" || entry?.type === "branch_summary") && entry.usage) {
			add(entry.usage);
		}
	}
	return totals;
}

export function parseRateLimitUsage(payload: unknown): UsageRemaining {
	const rateLimit = record(record(payload)?.rate_limit);
	if (!rateLimit) return emptyUsage();

	const result = emptyUsage();
	for (const key of ["primary_window", "secondary_window"] as const) {
		const window = record(rateLimit[key]);
		if (!window) continue;

		const remaining = remainingPercent(window.used_percent);
		if (remaining === null) continue;

		if (window.limit_window_seconds === FIVE_HOUR_WINDOW_SECONDS && result.fiveHour === null) {
			result.fiveHour = remaining;
		} else if (window.limit_window_seconds === WEEKLY_WINDOW_SECONDS && result.weekly === null) {
			result.weekly = remaining;
		}
	}
	return result;
}

/** Pi's Codex adapter uses the same account claim when it sets ChatGPT-Account-Id. */
export function accountIdFromAccessToken(token: string): string | undefined {
	try {
		const payloadSegment = token.split(".")[1];
		if (!payloadSegment) return undefined;
		const claims = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8")) as unknown;
		const authClaims = record(record(claims)?.["https://api.openai.com/auth"]);
		const accountId = authClaims?.chatgpt_account_id;
		return typeof accountId === "string" && accountId.length > 0 ? accountId : undefined;
	} catch {
		return undefined;
	}
}

export async function fetchCodexUsage(
	token: string,
	fetchImpl: typeof fetch = globalThis.fetch,
): Promise<UsageRemaining> {
	const accountId = accountIdFromAccessToken(token);
	if (!accountId) return emptyUsage();

	try {
		const response = await fetchImpl(CODEX_USAGE_URL, {
			method: "GET",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${token}`,
				"chatgpt-account-id": accountId,
				"user-agent": "codex-cli",
			},
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) return emptyUsage();
		return parseRateLimitUsage(await response.json());
	} catch {
		// Auth, network, timeout, rate-limit, and malformed-response failures are unavailable data.
		return emptyUsage();
	}
}

/** Owns provider switching, stale-data clearing, and single-flight refreshes. */
export class UsageTracker<M extends ProviderModel> {
	private model: M | undefined;
	private generation = 0;
	private stopped = false;
	private queued = false;
	private inFlight: Promise<void> | undefined;
	private currentUsage = emptyUsage();
	private readonly load: (model: M) => Promise<UsageRemaining>;
	private readonly onChange: () => void;

	constructor(load: (model: M) => Promise<UsageRemaining>, onChange: () => void) {
		this.load = load;
		this.onChange = onChange;
	}

	get usage(): UsageRemaining {
		return this.currentUsage;
	}

	setModel(model: M | undefined): Promise<void> {
		this.model = model;
		this.generation++;
		this.currentUsage = emptyUsage();
		this.onChange();
		return this.refresh();
	}

	refresh(): Promise<void> {
		if (this.stopped || !this.model || !isUsageProvider(this.model.provider)) return Promise.resolve();
		if (this.inFlight) {
			this.queued = true;
			return this.inFlight;
		}

		const model = this.model;
		const generation = this.generation;
		this.currentUsage = emptyUsage();
		this.onChange();

		const request = this.load(model)
			.then((usage) => {
				if (!this.stopped && generation === this.generation) {
					this.currentUsage = usage;
					this.onChange();
				}
			})
			.catch(() => {
				if (!this.stopped && generation === this.generation) {
					this.currentUsage = emptyUsage();
					this.onChange();
				}
			})
			.finally(async () => {
				this.inFlight = undefined;
				if (this.queued && !this.stopped) {
					this.queued = false;
					await this.refresh();
				}
			});
		this.inFlight = request;
		return request;
	}

	stop(): void {
		this.stopped = true;
		this.generation++;
		this.queued = false;
		this.model = undefined;
		this.currentUsage = emptyUsage();
		this.onChange();
	}
}

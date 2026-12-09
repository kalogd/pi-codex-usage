import assert from "node:assert/strict";
import test from "node:test";
import {
	accountIdFromAccessToken,
	CODEX_USAGE_URL,
	emptyUsage,
	fetchCodexUsage,
	FIVE_HOUR_WINDOW_SECONDS,
	isUsageProvider,
	parseRateLimitUsage,
	remainingPercent,
	sumSessionTokenTotals,
	UsageTracker,
	WEEKLY_WINDOW_SECONDS,
} from "../usage.ts";

function tokenWithAccount(accountId = "test-account"): string {
	const payload = Buffer.from(JSON.stringify({
		"https://api.openai.com/auth": { chatgpt_account_id: accountId },
	})).toString("base64url");
	return `header.${payload}.signature`;
}

test("converts consumed percentages to clamped remaining percentages", () => {
	assert.equal(remainingPercent(0), 100);
	assert.equal(remainingPercent(18), 82);
	assert.equal(remainingPercent(100), 0);
	assert.equal(remainingPercent(-5), 100);
	assert.equal(remainingPercent(105), 0);
	assert.equal(remainingPercent(Number.NaN), null);
	assert.equal(remainingPercent(Number.POSITIVE_INFINITY), null);
	assert.equal(remainingPercent("18"), null);
});

test("preserves cumulative input/output token totals from session entries", () => {
	assert.deepEqual(sumSessionTokenTotals([
		{ type: "usage", usage: { input: 100, output: 10 } },
		{ type: "message", message: { role: "assistant", usage: { input: 200, output: 20 } } },
		{ type: "message", message: { role: "toolResult", usage: { input: 5, output: 2 } } },
		{ type: "compaction", usage: { input: 50, output: 0 } },
		{ type: "user_message", usage: { input: 999, output: 999 } },
	]), { input: 355, output: 32 });
});

test("identifies five-hour and weekly limits by duration regardless of position", () => {
	assert.deepEqual(parseRateLimitUsage({
		rate_limit: {
			primary_window: { used_percent: 36, limit_window_seconds: WEEKLY_WINDOW_SECONDS },
			secondary_window: { used_percent: 18, limit_window_seconds: FIVE_HOUR_WINDOW_SECONDS },
		},
	}), { fiveHour: 82, weekly: 64 });
});

test("missing and malformed windows remain unavailable", () => {
	assert.deepEqual(parseRateLimitUsage({}), emptyUsage());
	assert.deepEqual(parseRateLimitUsage({ rate_limit: null }), emptyUsage());
	assert.deepEqual(parseRateLimitUsage({ rate_limit: {
		primary_window: { limit_window_seconds: FIVE_HOUR_WINDOW_SECONDS },
		secondary_window: { used_percent: "18", limit_window_seconds: WEEKLY_WINDOW_SECONDS },
	} }), emptyUsage());
	assert.deepEqual(parseRateLimitUsage({ rate_limit: {
		primary_window: { used_percent: Number.NaN, limit_window_seconds: FIVE_HOUR_WINDOW_SECONDS },
		secondary_window: { used_percent: 25, limit_window_seconds: 60 },
	} }), emptyUsage());
});

test("gets the ChatGPT account selection from the Codex OAuth token claim", () => {
	assert.equal(accountIdFromAccessToken(tokenWithAccount()), "test-account");
	assert.equal(accountIdFromAccessToken("not-a-jwt"), undefined);
	assert.equal(accountIdFromAccessToken(tokenWithAccount("")), undefined);
});

test("requests account usage with bearer auth and preserves the account ID", async () => {
	const token = tokenWithAccount("selected-account");
	let requestUrl = "";
	let requestInit: RequestInit | undefined;
	const usage = await fetchCodexUsage(token, async (input, init) => {
		requestUrl = String(input);
		requestInit = init;
		return new Response(JSON.stringify({ rate_limit: {
			primary_window: { used_percent: 18, limit_window_seconds: FIVE_HOUR_WINDOW_SECONDS },
			secondary_window: { used_percent: 36, limit_window_seconds: WEEKLY_WINDOW_SECONDS },
		} }), { status: 200, headers: { "content-type": "application/json" } });
	});

	assert.equal(requestUrl, CODEX_USAGE_URL);
	assert.equal(new Headers(requestInit?.headers).get("authorization"), `Bearer ${token}`);
	assert.equal(new Headers(requestInit?.headers).get("chatgpt-account-id"), "selected-account");
	assert.deepEqual(usage, { fiveHour: 82, weekly: 64 });
});

test("network, HTTP, and malformed-response failures return unavailable data", async () => {
	const token = tokenWithAccount();
	assert.deepEqual(await fetchCodexUsage(token, async () => { throw new Error("network failure"); }), emptyUsage());
	assert.deepEqual(await fetchCodexUsage(token, async () => new Response("", { status: 401 })), emptyUsage());
	assert.deepEqual(await fetchCodexUsage(token, async () => new Response("", { status: 429 })), emptyUsage());
	assert.deepEqual(await fetchCodexUsage(token, async () => new Response("{", { status: 200 })), emptyUsage());
	let requests = 0;
	assert.deepEqual(await fetchCodexUsage("ordinary-api-key", async () => {
		requests++;
		return new Response("{}", { status: 200 });
	}), emptyUsage());
	assert.equal(requests, 0);
});

test("provider switches clear old usage and only fetch for OpenAI providers", async () => {
	const requestedProviders: string[] = [];
	const tracker = new UsageTracker<{ provider: string }>(async (model) => {
		requestedProviders.push(model.provider);
		return { fiveHour: 82, weekly: 64 };
	}, () => {});

	await tracker.setModel({ provider: "anthropic" });
	assert.deepEqual(requestedProviders, []);
	await tracker.setModel({ provider: "openai-codex" });
	assert.deepEqual(tracker.usage, { fiveHour: 82, weekly: 64 });
	await tracker.setModel({ provider: "openai" });
	assert.deepEqual(tracker.usage, { fiveHour: 82, weekly: 64 });
	await tracker.setModel({ provider: "anthropic" });
	assert.deepEqual(tracker.usage, emptyUsage());
	assert.deepEqual(requestedProviders, ["openai-codex", "openai"]);
	assert.equal(isUsageProvider("anthropic"), false);
	tracker.stop();
});

test("serializes refreshes and ignores results from a previously selected model", async () => {
	const resolveRequests: Array<(usage: { fiveHour: number | null; weekly: number | null }) => void> = [];
	let requests = 0;
	const tracker = new UsageTracker<{ provider: string }>(() => {
		requests++;
		return new Promise((resolve) => resolveRequests.push(resolve));
	}, () => {});

	const first = tracker.setModel({ provider: "openai-codex" });
	const second = tracker.setModel({ provider: "openai" });
	assert.equal(requests, 1);
	resolveRequests[0]({ fiveHour: 1, weekly: 2 });
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(requests, 2);
	resolveRequests[1]({ fiveHour: 82, weekly: 64 });
	await Promise.all([first, second]);
	assert.deepEqual(tracker.usage, { fiveHour: 82, weekly: 64 });
	tracker.stop();
});

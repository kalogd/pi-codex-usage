import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import {
	emptyUsage,
	fetchCodexUsage,
	isUsageProvider,
	USAGE_REFRESH_INTERVAL_MS,
	UsageTracker,
	sumSessionTokenTotals,
	type UsageRemaining,
} from "./usage.ts";

const DIM = "dim";

type Model = NonNullable<ExtensionContext["model"]>;
type FooterContext = Pick<ExtensionContext, "sessionManager" | "getContextUsage">;
type TokenTotals = { input: number; output: number };
type FooterFactory = NonNullable<Parameters<ExtensionContext["ui"]["setFooter"]>[0]>;
type FooterTheme = Parameters<FooterFactory>[1];
type FooterData = Parameters<FooterFactory>[2];

function formatTokens(count: number): string {
	if (count < 1_000) return String(count);
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function sanitizeStatus(text: string): string {
	return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

function renderCodexFooter(
	ctx: FooterContext,
	model: Model | undefined,
	usage: UsageRemaining,
	tokenTotals: TokenTotals,
	autoCompactionEnabled: boolean,
	width: number,
	theme: FooterTheme,
	footerData: FooterData,
): string[] {
	const hourly = usage.fiveHour === null ? "--" : `${Math.round(usage.fiveHour)}%`;
	const weekly = usage.weekly === null ? "--" : `${Math.round(usage.weekly)}%`;
	const quota = `h: ${hourly} w: ${weekly}`;

	const contextUsage = ctx.getContextUsage();
	const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
	const contextPercentValue = contextUsage?.percent ?? 0;
	const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";
	const autoIndicator = autoCompactionEnabled ? " (auto)" : "";
	const contextDisplay = contextPercent === "?"
		? `?/${formatTokens(contextWindow)}${autoIndicator}`
		: `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;
	const contextStatColored = contextPercentValue > 90
		? theme.fg("error", contextDisplay)
		: contextPercentValue > 70
			? theme.fg("warning", contextDisplay)
			: contextDisplay;
	const tokenParts: string[] = [];
	if (tokenTotals.input) tokenParts.push(`↑${formatTokens(tokenTotals.input)}`);
	if (tokenTotals.output) tokenParts.push(`↓${formatTokens(tokenTotals.output)}`);
	const extensionStatuses = footerData.getExtensionStatuses();
	const guardStatus = extensionStatuses.get("completion-guard");
	const statsLeft = [tokenParts.join(" "), quota, contextStatColored, guardStatus ? sanitizeStatus(guardStatus) : ""].filter(Boolean).join(" • ");
	const left = theme.fg(DIM, statsLeft);
	const lines = [truncateToWidth(left, width, theme.fg(DIM, "..."))];
	const statuses = [...extensionStatuses.entries()]
		.filter(([key]) => key !== "completion-guard")
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => sanitizeStatus(text));
	if (statuses.length) {
		lines.push(truncateToWidth(statuses.join(" "), width, theme.fg(DIM, "...")));
	}
	return lines;
}

function installFooter(
	ctx: ExtensionContext,
	getContext: () => FooterContext,
	getModel: () => Model | undefined,
	getAutoCompactionEnabled: () => boolean,
	tracker: UsageTracker<Model>,
	setRender: (render: (() => void) | undefined) => void,
): void {
	ctx.ui.setFooter((tui, theme, footerData) => {
		const unsubscribeBranch = footerData.onBranchChange(() => tui.requestRender());
		let cachedTokenTotals: (TokenTotals & { sessionId: string; leafId: string | null; entryCount: number }) | undefined;
		const getTokenTotals = (): TokenTotals => {
			const sessionManager = getContext().sessionManager;
			const sessionId = sessionManager.getSessionId();
			const leafId = sessionManager.getLeafId();
			const entryCount = sessionManager.getEntryCount();
			if (cachedTokenTotals?.sessionId === sessionId && cachedTokenTotals.leafId === leafId && cachedTokenTotals.entryCount === entryCount) {
				return cachedTokenTotals;
			}
			const totals = sumSessionTokenTotals(sessionManager.getEntries());
			cachedTokenTotals = { ...totals, sessionId, leafId, entryCount };
			return cachedTokenTotals;
		};
		const component = {
			render(width: number): string[] {
				return renderCodexFooter(
					getContext(),
					getModel(),
					tracker.usage,
					getTokenTotals(),
					getAutoCompactionEnabled(),
					width,
					theme,
					footerData,
				);
			},
			dispose(): void {
				unsubscribeBranch();
				setRender(undefined);
			},
		};
		setRender(() => tui.requestRender());
		return component;
	});
}

export default function (pi: ExtensionAPI): void {
	let context: ExtensionContext | undefined;
	let activeModel: Model | undefined;
	let tracker: UsageTracker<Model> | undefined;
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let requestRender: (() => void) | undefined;
	let usingCustomFooter = false;

	const selectModel = (model: Model | undefined, ctx: ExtensionContext): void => {
		const wasUsageProvider = isUsageProvider(activeModel?.provider);
		activeModel = model;
		context = ctx;
		const isNowUsageProvider = isUsageProvider(model?.provider);

		if (isNowUsageProvider && !wasUsageProvider) {
			installFooter(ctx, () => context ?? ctx, () => activeModel, () => pi.getSettings().compaction?.enabled ?? true, tracker!, (render) => { requestRender = render; });
			usingCustomFooter = true;
		} else if (!isNowUsageProvider && wasUsageProvider) {
			requestRender = undefined;
			ctx.ui.setFooter(undefined);
			usingCustomFooter = false;
		} else if (isNowUsageProvider) {
			requestRender?.();
		}
		void tracker?.setModel(model);
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;

		if (pollTimer) clearInterval(pollTimer);
		tracker?.stop();
		context = ctx;
		activeModel = ctx.model;
		requestRender = undefined;
		usingCustomFooter = false;

		tracker = new UsageTracker<Model>(async (model) => {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok || !auth.apiKey) return emptyUsage();
			return fetchCodexUsage(auth.apiKey);
		}, () => requestRender?.());

		if (isUsageProvider(activeModel?.provider)) {
			installFooter(ctx, () => context ?? ctx, () => activeModel, () => pi.getSettings().compaction?.enabled ?? true, tracker, (render) => { requestRender = render; });
			usingCustomFooter = true;
		}
		void tracker.setModel(activeModel);
		pollTimer = setInterval(() => void tracker?.refresh(), USAGE_REFRESH_INTERVAL_MS);
	});

	pi.on("model_select", (event, ctx) => {
		if (!tracker || ctx.mode !== "tui") return;
		selectModel(event.model, ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (pollTimer) clearInterval(pollTimer);
		pollTimer = undefined;
		tracker?.stop();
		tracker = undefined;
		if (usingCustomFooter && ctx.mode === "tui") ctx.ui.setFooter(undefined);
		usingCustomFooter = false;
		requestRender = undefined;
		context = undefined;
		activeModel = undefined;
	});
}

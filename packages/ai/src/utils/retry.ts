import type { AssistantMessage } from "../types.ts";
import { normalizeProviderError, safeJsonStringify } from "./error-body.ts";
import { isContextOverflowMessage } from "./overflow.ts";

function buildProviderErrorPattern(patterns: readonly string[]): RegExp {
	return new RegExp(patterns.join("|"), "i");
}

const NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN = buildProviderErrorPattern([
	// OpenCode Go/free-tier limits returned as 429 JSON error types by OpenCode's
	// Zen API. These are subscription/account limits, not transient throttles.
	"GoUsageLimitError",
	"FreeUsageLimitError",

	// OpenCode Go subscription-limit text asks users to enable available-balance
	// usage after rolling/weekly/monthly limits are reached.
	"Monthly usage limit reached",
	"available balance",

	// Generic quota/budget/billing exhaustion. `insufficient_quota` is OpenAI's
	// quota/billing error code; the other strings cover common gateway wording.
	"insufficient_quota",
	"out of budget",
	"quota exceeded",
	"quota[_ -]exhausted",
	"insufficient[_ -]balance",
	"credit[_ -]balance",
	"(?:weekly|monthly|daily|subscription)[_ -](?:usage[_ -])?limit[_ -]reached",
	"usage[_ -]limit[_ -]reached",
	"billing",

	// Sign in with ChatGPT: the subscription's shared usage limit, which resets
	// after hours rather than seconds.
	"subscription_sharing_usage_limit_exceeded",
	// Sign in with ChatGPT on a ChatGPT Business plan: a usage limit set by the
	// workspace admin. Only the admin can raise it.
	"subscription_sharing_workplace_individual_usage_limit_exceeded",

	// Zhipu/Z.ai (open.bigmodel.cn) error code 1308: the plan's usage limit is
	// reached, sent as HTTP 429. It resets after hours, not seconds (#11537).
	'"code"\\s*:\\s*"?1308(?![0-9])',
]);

const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([
	// Generic provider load, HTTP status, and server-side transient failures.
	"overloaded",
	"server_busy",
	"servers are currently busy",
	"currently experiencing high demand",
	"model is at capacity",
	"rate.?limit",
	"too many requests",
	// Also matches "The service is temporarily unavailable" (#10965).
	"service.?(?:is.?)?(?:temporarily.?)?unavailable",
	"server.?error",
	"internal.?error",

	// Wrapper/provider text for transient upstream failures, including OpenRouter
	// "Provider returned error" responses (#2264) and gateway wording such as
	// "The upstream provider returned an error" (#10842).
	"provider.?returned.?(?:an.?)?error",
	"exceeded request buffer limit while retrying upstream",
	// Gateway failure relaying the upstream response stream, sent as an OpenAI
	// Responses `response.failed` event without an error code (#10920).
	"unable to forward upstream",
	// Other gateway upstream failures relayed as `response.failed` error codes (#10920).
	"upstream.?request.?failed",
	"upstream_stream_read_error",
	"stream was interrupted",
	"http/?2 stream failed",

	// Network, proxy, and fetch transport failures. This includes OpenAI Codex
	// raw-fetch failures such as "upstream connect", "connection refused", and
	// "reset before headers" (#733), plus OpenRouter connection drops (#3317).
	"network.?error",
	"connection.?error",
	"connection.?refused",
	"connection.?lost",
	"other side closed",
	"fetch failed",
	// node-fetch system errors, e.g. the Google ADC OAuth token refresh used by
	// google-vertex. The reason is often empty (#10996).
	"request to \\S+ failed, reason:",
	"getaddrinfo",
	"ENOTFOUND",
	"EAI_AGAIN",
	"upstream.?connect",
	"reset before headers",
	"socket hang up",
	"socket connection was closed",
	"timed? out",
	"timeout",
	"terminated",

	// WebSocket transports can report close/error text instead of HTTP/fetch text.
	"websocket.?closed",
	"websocket.?error",

	// Premature stream endings from SDKs and transports. Anthropic can throw
	// "stream ended without ..." and "Anthropic stream ended before message_stop"
	// (#4433); Bedrock/Smithy can throw an HTTP/2 no-response error (#3594).
	"ended without",
	"stream ended before message_stop",
	"stream ended before a terminal response event",
	"http2 request did not get a response",
	// Codex CLI mid-stream disconnect, relayed by proxies that wrap the Codex CLI,
	// e.g. "stream disconnected before completion: stream closed before response.completed" (#11057).
	"stream disconnected before completion",
	// Magpie gateway relaying a dropped upstream Anthropic stream, e.g.
	// "Claude Code's stream from Anthropic was cut short after the reply had begun" (#11879).
	"cut short after the reply had begun",
	// Node ERR_HTTP2_STREAM_CANCEL: the HTTP/2 session died before the request was
	// sent, e.g. after the Bedrock SDK's 5-minute session timeout (#10379).
	"pending stream has been canceled",

	// Explicit retry guidance emitted mid-stream by OpenAI Responses and Bedrock
	// stream exceptions (#6019).
	"you can retry your request",
	"try your request again",
	"please retry your request",

	// gRPC based providers (e.g. NVIDIA NIM)
	"ResourceExhausted",

	// Sign in with ChatGPT: usage or user data temporarily unavailable. Usage
	// failures can arrive mid-stream without an HTTP 503 in the message.
	"subscription_sharing_usage_unavailable",
	"subscription_sharing_user_unavailable",
]);

export type ProviderFailureKind =
	| "cancelled"
	| "timeout"
	| "context"
	| "auth"
	| "quota"
	| "rate_limit"
	| "network"
	| "server"
	| "invalid"
	| "unknown";

/** Classification is for model traffic. It does not make a side effect safe to replay. */
export interface ProviderFailure {
	kind: ProviderFailureKind;
	retryable: boolean;
	retryAfterMs?: number;
}

export function providerRetryAfterMs(headers: Headers): number | undefined {
	const retryAfterMs = headers.get("retry-after-ms");
	if (retryAfterMs !== null && Number.isFinite(Number(retryAfterMs))) return Math.max(0, Number(retryAfterMs));
	const retryAfter = headers.get("retry-after");
	if (!retryAfter) return undefined;
	const seconds = Number(retryAfter);
	const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
	return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

const AUTH_PATTERN =
	/invalid[_ -](?:x-)?api[_ -]?key|api.?key.*(?:not configured|not found|required)|no api key|invalid_grant|authentication[_ -]error|unauthori[sz]ed|permission[_ -]denied|invalid[_ -](?:auth|access)[_ -]token|token[_ -](?:expired|revoked)|ExpiredTokenException|(?:invalid|expired|missing)[_ -]credentials/i;
const CANCEL_PATTERN =
	/\b(?:AbortError|APIUserAbortError)\b|^(?:(?:the )?request (?:was )?)?(?:aborted|cancelled|canceled)[.!]?$|\bcancel(?:led|ed) by (?:the )?user\b/i;
const TIMEOUT_PATTERN = /timed? out|timeout|deadline[_ -]exceeded/i;
const NETWORK_PATTERN =
	/fetch failed|network[_ -]?error|connection|socket|ENOTFOUND|EAI_AGAIN|E(?:CONNRESET|CONNREFUSED|PIPE)|getaddrinfo|reset before headers|upstream.?connect|terminated|stream.*(?:closed|interrupted|disconnected|failed|ended|cut short|has been canceled)/i;
const RATE_LIMIT_PATTERN = /rate.?limit|too many requests|throttl|ResourceExhausted/i;

function statusFromText(text: string): number | undefined {
	const matched = text.match(
		/^\s*(?:Error:\s*)?(?:([45]\d{2})(?=[:\s]|$)|(?:[^:\n]+? API error|HTTP(?: status(?: code)?)?)\s*[:(]?\s*([45]\d{2})(?=[:\s)]|$))/i,
	);
	return matched ? Number(matched[1] ?? matched[2]) : undefined;
}

export function classifyProviderFailure(error: unknown, provider?: string): ProviderFailure {
	const normalized = error instanceof Error ? normalizeProviderError(error) : undefined;
	const record = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
	const message =
		normalized?.message ??
		(typeof error === "string"
			? error
			: typeof record?.message === "string"
				? record.message
				: safeJsonStringify(error));
	const status = normalized?.status ?? (typeof record?.status === "number" ? record.status : statusFromText(message));
	const text = [
		message,
		normalized?.body,
		record?.code,
		record?.name,
		record?.error && !normalized ? safeJsonStringify(record.error) : undefined,
	]
		.filter((value): value is string | number => typeof value === "string" || typeof value === "number")
		.join("\n");
	const permanent = (kind: ProviderFailureKind): ProviderFailure => ({ kind, retryable: false });
	const headers = record?.headers instanceof Headers ? record.headers : undefined;
	const transient = (kind: ProviderFailureKind): ProviderFailure => {
		const delay = headers && providerRetryAfterMs(headers);
		return {
			kind,
			retryable: headers?.get("x-should-retry") !== "false",
			...(delay === undefined ? {} : { retryAfterMs: delay }),
		};
	};
	if (
		CANCEL_PATTERN.test(message) ||
		(typeof record?.name === "string" && CANCEL_PATTERN.test(record.name)) ||
		(typeof record?.code === "string" && /^(?:ABORT_ERR|ERR_ABORTED|ERR_CANCELED)$/i.test(record.code))
	)
		return permanent("cancelled");
	if (status === 401 || status === 403 || AUTH_PATTERN.test(text)) return permanent("auth");
	if (status === 402 || NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(text)) return permanent("quota");
	if (
		/\b(?:CONTEXT|SUMMARY)_BUDGET_EXCEEDED\b/i.test(text) ||
		status === 413 ||
		isContextOverflowMessage(text, provider)
	)
		return permanent("context");
	if (/^Server requested .*?retry delay \(max:/i.test(message)) return permanent("rate_limit");
	if (status === 408 || status === 504) return transient("timeout");
	if (status === 429) return transient("rate_limit");
	if (status === 409 || (status !== undefined && status >= 500)) return transient("server");
	if (status !== undefined && status >= 400) return permanent("invalid");
	if (TIMEOUT_PATTERN.test(text)) return transient("timeout");
	if (RATE_LIMIT_PATTERN.test(text)) return transient("rate_limit");
	if (NETWORK_PATTERN.test(text)) return transient("network");
	if (RETRYABLE_PROVIDER_ERROR_PATTERN.test(text)) return transient("server");
	return permanent("unknown");
}

/**
 * Retry policy: bounded attempts with exponential backoff (`baseDelayMs * 2^(attempt-1)`).
 * `maxAgentDelayMs` caps each computed delay and defaults to 60 seconds.
 * Matches `settings.retry` (`enabled`, `maxRetries`, `baseDelayMs`, `maxAgentDelayMs`) in coding-agent; kept
 * here so the classifier and the policy-driven retry loop live together and stay reusable
 * by the SDK and other callers.
 */
export interface RetryPolicy {
	enabled: boolean;
	/** Max retry attempts (0 = no retries). The initial call never counts as a retry. */
	maxRetries: number;
	/** Base delay in ms. Per-attempt delay is `baseDelayMs * 2^(attempt-1)` before jitter. */
	baseDelayMs: number;
	/** Optional cap for agent-level retry delays in ms. Defaults to 60 seconds. */
	maxAgentDelayMs?: number;
	/** Optional cap for a provider's requested backoff (zero disables this cap, not the agent cap). */
	maxProviderDelayMs?: number;
}

export const DEFAULT_MAX_AGENT_RETRY_DELAY_MS = 60_000;

export function retryDelayMs(policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs">, attempt: number): number {
	const delay = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
	const safeDelay = Number.isSafeInteger(delay) ? delay : Number.MAX_SAFE_INTEGER;
	return Math.min(safeDelay, policy.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS);
}

/** Optional callbacks emitted by {@link retryAssistantCall} around each retry. */
export interface RetryCallbacks {
	/** Emitted before the backoff sleep of each retry attempt (1-indexed). */
	onRetryScheduled?: (
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		errorMessage: string,
	) => void | Promise<void>;
	/** Emitted after the backoff sleep, immediately before the retried call starts. */
	onRetryAttemptStart?: () => void | Promise<void>;
	/** Emitted once when the loop ends: success if a later call completed normally. */
	onRetryFinished?: (success: boolean, attempt: number, finalError?: string) => void | Promise<void>;
}

class RetrySleepAbortError extends Error {
	constructor() {
		super("Aborted");
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new RetrySleepAbortError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(new RetrySleepAbortError());
		};
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Run a single assistant-producing call with bounded retry on transient errors.
 *
 * Behavior:
 * - A successful response is returned immediately. Aborts are terminal and never
 *   retried, but reported as unsuccessful if they happen after a retry was scheduled.
 *   Aborts during the backoff sleep are normalized to an aborted `AssistantMessage`
 *   too, so callers do not need to care when cancellation happened.
 * - A non-retryable error (per {@link isRetryableAssistantError}, including quota/
 *   billing exhaustion) is returned immediately so deterministic errors fail fast.
 * - Otherwise retries up to `maxRetries` times with exponential backoff, emitting
 *   `onRetryScheduled` before each sleep, `onRetryAttemptStart` after each sleep before
 *   the retried call starts, and `onRetryFinished` once at the end (whether the loop
 *   ends in success, exhausted retries, or an aborted backoff).
 *
 * When `policy` is undefined or disabled, the first response is returned unchanged
 * (equivalent to calling `produce()` directly).
 */
export async function retryAssistantCall(
	produce: () => Promise<AssistantMessage>,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	const maxAttempts = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	let lastRetry: { attempt: number; errorMessage: string } | undefined;
	signal?.throwIfAborted();
	for (;;) {
		const response = await produce();

		// Abort: terminal but not successful. Never retry an aborted message.
		if (response.stopReason === "aborted") {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt);
			return response;
		}

		// Success: non-error, non-abort responses return as-is.
		if (response.stopReason !== "error") {
			if (lastRetry) await callbacks?.onRetryFinished?.(true, lastRetry.attempt);
			return response;
		}

		// Non-retryable, or budget exhausted: return the final error message.
		const serverDelay = response.providerFailure?.retryAfterMs;
		if (
			attempt >= maxAttempts ||
			!isRetryableAssistantError(response) ||
			!canWaitForProviderRetry(serverDelay, policy)
		) {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt, response.errorMessage);
			return response;
		}

		attempt++;
		lastRetry = { attempt, errorMessage: response.errorMessage || "Unknown error" };
		const delayMs = Math.max(retryDelayMs(policy!, attempt), serverDelay ?? 0);
		await callbacks?.onRetryScheduled?.(attempt, maxAttempts, delayMs, lastRetry.errorMessage);

		// Normalize aborts during retry backoff to the same AssistantMessage shape as
		// provider stream aborts, so callers do not need to care when cancellation happened.
		try {
			await sleep(delayMs, signal);
			await callbacks?.onRetryAttemptStart?.();
			if (signal?.aborted) throw new RetrySleepAbortError();
		} catch (error) {
			await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
			if (error instanceof RetrySleepAbortError) {
				const { errorMessage: _errorMessage, ...rest } = response;
				return { ...rest, stopReason: "aborted" };
			}
			throw error;
		}
	}
}

/**
 * Classifies whether a failed assistant message looks like a transient provider
 * or transport error, so callers can decide if the last assistant turn should be
 * restarted.
 *
 * This does not implement retry policy. Callers should first handle context
 * overflow separately, then apply their own retry budget, backoff, and reporting
 * before restarting the assistant turn.
 */
export function isRetryableAssistantError(message: AssistantMessage): boolean {
	return (
		message.stopReason === "error" &&
		(message.providerFailure?.kind !== "unknown" && message.providerFailure
			? message.providerFailure
			: classifyProviderFailure(message.errorMessage, message.provider)
		).retryable
	);
}

export function canWaitForProviderRetry(
	serverDelay: number | undefined,
	policy?: Pick<RetryPolicy, "maxAgentDelayMs" | "maxProviderDelayMs">,
): boolean {
	if (serverDelay === undefined) return true;
	const agentCap = policy?.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS;
	const providerCap = policy?.maxProviderDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS;
	return serverDelay <= agentCap && (providerCap === 0 || serverDelay <= providerCap);
}

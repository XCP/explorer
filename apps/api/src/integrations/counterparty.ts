import type { CounterpartyProtocolStatus, UpstreamProtocolStatus } from "@xcp/shared/stats";
import { freshCounterpartyUrl } from "#api/integrations/fresh-read";
/** Counterparty HTTP client — fetch + decode (precision-safe) with good-citizen backoff. */
import { parseCounterpartyJson } from "#api/indexer/codec";
import { discard } from "#api/lib/net";

export type { CounterpartyProtocolStatus, UpstreamProtocolStatus };

const PROTOCOL_STATUS_HEADER = "x-counterparty-protocol-status";
const REQUIRED_VERSION_HEADER = "x-counterparty-required-version";

const PROTOCOL_STATUSES: ReadonlySet<CounterpartyProtocolStatus> = new Set([
  "compatible",
  "upgrade_pending",
  "incompatible",
  "unknown",
  "stale",
  "bypassed",
]);

export type FailFastProtocolStatus = "incompatible" | "unknown";

export class CounterpartyProtocolError extends Error {
  readonly status = 503 as const;
  readonly protocolStatus: FailFastProtocolStatus;
  readonly requiredVersion: string | null;

  constructor(path: string, protocolStatus: FailFastProtocolStatus, requiredVersion: string | null) {
    const versionDetail = requiredVersion ? `, required version ${requiredVersion}` : "";
    super(`Counterparty ${path} 503: protocol ${protocolStatus}${versionDetail}`);
    this.name = "CounterpartyProtocolError";
    this.protocolStatus = protocolStatus;
    this.requiredVersion = requiredVersion;
  }
}

let upstreamProtocolStatus: UpstreamProtocolStatus | null = null;

export function getUpstreamProtocolStatus(): UpstreamProtocolStatus | null {
  return upstreamProtocolStatus ? { ...upstreamProtocolStatus } : null;
}

export function resetUpstreamProtocolStatus(): void {
  upstreamProtocolStatus = null;
}

function parseProtocolStatus(raw: string | null): CounterpartyProtocolStatus | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase() as CounterpartyProtocolStatus;
  return PROTOCOL_STATUSES.has(normalized) ? normalized : null;
}

function observeProtocolStatus(response: Response): UpstreamProtocolStatus | null {
  const status = parseProtocolStatus(response.headers.get(PROTOCOL_STATUS_HEADER));
  if (!status) return null;
  const requiredVersion = response.headers.get(REQUIRED_VERSION_HEADER)?.trim() || null;
  const previous = upstreamProtocolStatus;
  const next: UpstreamProtocolStatus = {
    status,
    required_version: requiredVersion,
    observed_at: Math.floor(Date.now() / 1000),
  };
  upstreamProtocolStatus = next;
  const transitioned = previous?.status !== status || previous?.required_version !== requiredVersion;
  if (status !== "compatible" && transitioned) {
    console.warn({
      event: "counterparty_protocol_status",
      status,
      required_version: requiredVersion,
      previous_status: previous?.status ?? null,
      http_status: response.status,
    });
  }
  return next;
}

export function parseCounterpartyResponse<T = unknown>(text: string): T {
  const value: unknown = parseCounterpartyJson(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Counterparty response must be an object");
  }
  const envelope = value as Record<string, unknown>;
  if (envelope.error !== undefined && envelope.error !== null) {
    const detail = typeof envelope.error === "string" ? envelope.error.slice(0, 120) : "provider error";
    throw new Error(`Counterparty response error: ${detail}`);
  }
  return value as T;
}

const MAX_BACKOFF_MS = 8_000;

const backoffMs = (attempt: number, retryAfter = 0) => {
  const requested = retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
  const bounded = Math.min(MAX_BACKOFF_MS, requested);
  // Jitter prevents every scheduled Worker invocation from retrying a recovering provider together.
  return Math.round(bounded * (0.75 + Math.random() * 0.5));
};

export interface CounterpartyRequestOptions {
  timeoutMs?: number;
  totalTimeoutMs?: number;
  maxRetries?: number;
  malformedRetries?: number;
}

export async function counterpartyJson<T = unknown>(
  api: string,
  path: string,
  options: CounterpartyRequestOptions = {},
): Promise<T> {
  const { timeoutMs = 45_000, totalTimeoutMs = 120_000, maxRetries = 4, malformedRetries = 2 } = options;
  const deadline = Date.now() + totalTimeoutMs;
  // On rate-limit (429) or upstream 5xx, wait and retry instead of hammering Counterparty.
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Counterparty ${path} request deadline exceeded`);
    const response = await fetch(freshCounterpartyUrl(`${api}${path}`), {
      signal: AbortSignal.timeout(Math.min(timeoutMs, remaining)),
    });
    const protocol = observeProtocolStatus(response);
    if (response.ok) {
      try {
        return parseCounterpartyResponse<T>(await response.text());
      } catch (error) {
        if (attempt < malformedRetries) {
          const delay = Math.min(backoffMs(attempt), deadline - Date.now());
          if (delay <= 0) throw new Error(`Counterparty ${path} request deadline exceeded`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
    if (response.status === 503 && (protocol?.status === "incompatible" || protocol?.status === "unknown")) {
      await discard(response);
      throw new CounterpartyProtocolError(path, protocol.status, protocol.required_version);
    }
    const retryable = (response.status === 429 || response.status >= 500) && attempt < maxRetries;
    const retryAfter = Number.parseInt(response.headers.get("retry-after") || "", 10);
    // This is the hot sync path, and a Counterparty node under load answers 429
    // for a run of requests. Holding each refused body across its backoff — up
    // to four per call, with a two-minute deadline — is the shape that exhausts
    // the six outbound connections a Worker gets.
    await discard(response);
    if (retryable) {
      const delay = Math.min(backoffMs(attempt, retryAfter), deadline - Date.now());
      if (delay <= 0) throw new Error(`Counterparty ${path} request deadline exceeded`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    throw new Error(`Counterparty ${path} ${response.status}`);
  }
}

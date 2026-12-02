/**
 * @file src/worker/services/outbound-webhook.ts
 * @description Platform-agnostic outbound webhook dispatcher notifying external consumers when
 * a new inbound email is persisted, with optional domain filtering and HMAC-SHA256 signing.
 */

import type { PostletEnv } from "../env";

const MAX_WEBHOOK_BODY_CHARS = 256 * 1024;
const textEncoder = new TextEncoder();

export interface OutboundWebhookAttachmentSummary {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

export interface OutboundInboundWebhookPayload {
  event: "email.received";
  messageId: string;
  threadId: string;
  rfcMessageId: string | null;
  from: string;
  fromName: string;
  to: string[];
  recipientAddress: string;
  subject: string;
  textBody: string;
  htmlBody: string;
  headers: Record<string, string>;
  receivedAt: string;
  truncated: boolean;
  attachments: OutboundWebhookAttachmentSummary[];
}

export interface DispatchInboundWebhookResult {
  dispatched: boolean;
  status?: number;
  skippedReason?: string;
}

/**
 * Signs `${timestamp}.${rawBody}` using HMAC-SHA256 and returns `sha256=<lowercaseHex>`.
 */
export async function signWebhookPayload(
  secret: string,
  timestamp: string,
  rawBody: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(`${timestamp}.${rawBody}`),
  );
  const hex = Array.from(new Uint8Array(signatureBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

function parseDomainAllowlist(raw?: string): Set<string> | null {
  if (!raw?.trim()) return null;
  const domains = raw
    .split(",")
    .map((d) => d.trim().replace(/^@+/, "").toLowerCase())
    .filter(Boolean);
  return domains.length > 0 ? new Set(domains) : null;
}

function capField(value: string): { value: string; truncated: boolean } {
  if (value.length <= MAX_WEBHOOK_BODY_CHARS) {
    return { value, truncated: false };
  }
  return { value: value.slice(0, MAX_WEBHOOK_BODY_CHARS), truncated: true };
}

/**
 * Dispatches an `email.received` webhook to `env.INBOUND_WEBHOOK_URL` when configured.
 * Retries once after 250 ms on network failure or HTTP 5xx, and logs failures without throwing
 * so inbound mail persistence is never blocked by downstream outages.
 */
export async function dispatchInboundWebhook(
  env: PostletEnv,
  input: Omit<OutboundInboundWebhookPayload, "event" | "truncated">,
  fetchFn?: typeof fetch,
): Promise<DispatchInboundWebhookResult> {
  const targetUrl = env.INBOUND_WEBHOOK_URL?.trim();
  if (!targetUrl) {
    return { dispatched: false, skippedReason: "not_configured" };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    return { dispatched: false, skippedReason: "invalid_url" };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { dispatched: false, skippedReason: "invalid_url" };
  }

  const allowlist = parseDomainAllowlist(env.INBOUND_WEBHOOK_DOMAINS);
  if (allowlist) {
    const recipientDomain = (input.recipientAddress.split("@")[1] ?? "").trim().toLowerCase();
    if (!recipientDomain || !allowlist.has(recipientDomain)) {
      return { dispatched: false, skippedReason: "domain_filtered" };
    }
  }

  const cappedText = capField(input.textBody ?? "");
  const cappedHtml = capField(input.htmlBody ?? "");
  const payload: OutboundInboundWebhookPayload = {
    event: "email.received",
    ...input,
    textBody: cappedText.value,
    htmlBody: cappedHtml.value,
    truncated: cappedText.truncated || cappedHtml.truncated,
  };

  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Postlet-Event": "email.received",
    "X-Postlet-Delivery": input.messageId,
    "X-Postlet-Timestamp": timestamp,
  };

  const secret = env.INBOUND_WEBHOOK_SECRET?.trim();
  if (secret) {
    headers["X-Postlet-Signature"] = await signWebhookPayload(secret, timestamp, rawBody);
  }

  const transportFetch: typeof fetch = fetchFn ?? ((url, init) => globalThis.fetch(url, init));

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await transportFetch(targetUrl, {
        method: "POST",
        headers,
        body: rawBody,
      });
      if (response.ok || (response.status < 500 && response.status !== 429)) {
        if (!response.ok) {
          console.error(
            JSON.stringify({
              message: "outbound inbound webhook rejected",
              status: response.status,
              messageId: input.messageId,
            }),
          );
        }
        return { dispatched: response.ok, status: response.status };
      }
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      console.error(
        JSON.stringify({
          message: "outbound inbound webhook failed after retry",
          status: response.status,
          messageId: input.messageId,
        }),
      );
      return { dispatched: false, status: response.status };
    } catch (err) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      console.error(
        JSON.stringify({
          message: "outbound inbound webhook error",
          messageId: input.messageId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return { dispatched: false, skippedReason: "network_error" };
    }
  }

  return { dispatched: false, skippedReason: "unknown" };
}

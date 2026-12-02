/**
 * @file tests/outbound-webhook-and-retention.test.ts
 * @description Tests Postlet's generic platform-agnostic outbound inbound-email push webhook,
 * `/api/v1/threads` query filters (`address`, `domain`, `since`), and scheduled inbound retention pruning.
 */

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/worker/index";
import { bytesToBase64 } from "../src/worker/lib/crypto";
import { createAddress } from "../src/worker/services/addresses";
import { createAgentKey } from "../src/worker/services/agent-keys";
import { handleCloudflareInboundEmail } from "../src/worker/services/inbound-cloudflare";
import { pruneOldInboundMessages } from "../src/worker/services/mail";
import {
  dispatchInboundWebhook,
  signWebhookPayload,
} from "../src/worker/services/outbound-webhook";
import {
  buildTestEnv,
  createMockResendFetch,
  createSignedWebhookHeaders,
  resetDatabaseAndStorage,
} from "./helpers/test-env";

const textEncoder = new TextEncoder();

function createMockForwardableEmail(options: {
  from: string;
  to: string;
  subject: string;
  messageId: string;
  text?: string;
  html?: string;
  attachment?: { filename: string; contentType: string; data: Uint8Array };
}): ForwardableEmailMessage {
  const boundary = "----=_Part_Webhook_Test_001";
  const headersList: Array<[string, string]> = [
    ["From", options.from],
    ["To", options.to],
    ["Subject", options.subject],
    ["Message-ID", options.messageId],
    ["Date", "Sun, 22 Nov 2026 12:00:00 +0000"],
    ["MIME-Version", "1.0"],
  ];

  const lines: string[] = [
    ...headersList.map(([k, v]) => `${k}: ${v}`),
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    "",
    options.text ?? "Plain text body",
    "",
    `--${boundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    "",
    options.html ?? "<p>HTML body</p>",
    "",
  ];

  if (options.attachment) {
    lines.push(
      `--${boundary}`,
      `Content-Type: ${options.attachment.contentType}; name="${options.attachment.filename}"`,
      `Content-Disposition: attachment; filename="${options.attachment.filename}"`,
      `Content-Transfer-Encoding: base64`,
      "",
      bytesToBase64(options.attachment.data),
      "",
    );
  }
  lines.push(`--${boundary}--`, "");

  const bytes = textEncoder.encode(lines.join("\r\n"));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

  return {
    from: options.from.replace(/^.*<([^>]+)>$/, "$1").trim().toLowerCase(),
    to: options.to.toLowerCase(),
    headers: new Headers(headersList),
    raw: stream,
    rawSize: bytes.byteLength,
    setReject() {},
    async forward() {},
    async reply() {},
  } as unknown as ForwardableEmailMessage;
}

describe("Generic Outbound Inbound Webhook, Thread Filters & Retention", () => {
  beforeEach(async () => {
    await resetDatabaseAndStorage();
  });

  it("is a complete no-op when INBOUND_WEBHOOK_URL is unset and enforces domain allowlists", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    };

    const basePayload = {
      messageId: "m-1",
      threadId: "t-1",
      rfcMessageId: "<m1@example.org>",
      from: "sender@external.org",
      fromName: "Sender",
      to: ["alerts@mail.example.com"],
      recipientAddress: "alerts@mail.example.com",
      subject: "Notice",
      textBody: "Body",
      htmlBody: "<p>Body</p>",
      headers: {},
      receivedAt: "2026-12-01T00:00:00.000Z",
      attachments: [],
    };

    const unsetRes = await dispatchInboundWebhook(buildTestEnv(), basePayload, mockFetch);
    expect(unsetRes).toEqual({ dispatched: false, skippedReason: "not_configured" });
    expect(calls).toBe(0);

    const filteredEnv = buildTestEnv({
      INBOUND_WEBHOOK_URL: "https://consumer.example.org/inbound",
      INBOUND_WEBHOOK_DOMAINS: "other.example.com",
    });
    const filteredRes = await dispatchInboundWebhook(filteredEnv, basePayload, mockFetch);
    expect(filteredRes).toEqual({ dispatched: false, skippedReason: "domain_filtered" });
    expect(calls).toBe(0);
  });

  it("signs payloads with HMAC-SHA256, caps massive bodies with truncated=true, and retries once on 5xx", async () => {
    const requests: Array<{ url: string; headers: Headers; body: string }> = [];
    let attempt = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      attempt += 1;
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
      });
      if (attempt === 1) {
        return new Response("upstream error", { status: 503 });
      }
      return new Response("accepted", { status: 202 });
    };

    const testEnv = buildTestEnv({
      INBOUND_WEBHOOK_URL: "https://consumer.example.org/inbound",
      INBOUND_WEBHOOK_SECRET: "shared-secret-123",
      INBOUND_WEBHOOK_DOMAINS: "mail.example.com",
    });

    const hugeBody = "x".repeat(300 * 1024);
    const res = await dispatchInboundWebhook(
      testEnv,
      {
        messageId: "m-2",
        threadId: "t-2",
        rfcMessageId: "<m2@example.org>",
        from: "sender@external.org",
        fromName: "Sender",
        to: ["alerts@mail.example.com"],
        recipientAddress: "alerts@mail.example.com",
        subject: "Huge Newsletter",
        textBody: hugeBody,
        htmlBody: "<p>short</p>",
        headers: { "list-unsubscribe": "<https://example.org/unsub>" },
        receivedAt: "2026-12-01T00:00:00.000Z",
        attachments: [{ id: "att-1", filename: "cal.ics", contentType: "text/calendar", sizeBytes: 120 }],
      },
      mockFetch,
    );

    expect(res).toEqual({ dispatched: true, status: 202 });
    expect(requests).toHaveLength(2);
    const delivered = requests[1];
    expect(delivered.headers.get("X-Postlet-Event")).toBe("email.received");
    expect(delivered.headers.get("X-Postlet-Delivery")).toBe("m-2");

    const ts = delivered.headers.get("X-Postlet-Timestamp")!;
    const expectedSig = await signWebhookPayload("shared-secret-123", ts, delivered.body);
    expect(delivered.headers.get("X-Postlet-Signature")).toBe(expectedSig);

    const parsed = JSON.parse(delivered.body) as {
      truncated: boolean;
      textBody: string;
      attachments: Array<{ id: string }>;
    };
    expect(parsed.truncated).toBe(true);
    expect(parsed.textBody.length).toBe(256 * 1024);
    expect(parsed.attachments).toHaveLength(1);
  });

  it("pushes webhook from both Cloudflare Email Routing inbound and Resend email.received", async () => {
    const pushed: Array<{ recipientAddress: string; subject: string; attachmentCount: number }> = [];
    const webhookFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        recipientAddress: string;
        subject: string;
        attachments: unknown[];
      };
      pushed.push({
        recipientAddress: parsed.recipientAddress,
        subject: parsed.subject,
        attachmentCount: parsed.attachments.length,
      });
      return new Response("ok", { status: 200 });
    };

    const testEnv = buildTestEnv({
      INBOUND_WEBHOOK_URL: "https://consumer.example.org/inbound",
      INBOUND_WEBHOOK_SECRET: "wh-secret",
    });

    // 1. Cloudflare Email Routing path
    const rawMsg = createMockForwardableEmail({
      from: "Newsletter <news@provider.org>",
      to: "updates@mail.example.com",
      subject: "Upcoming Live Sessions",
      messageId: "<cf-push-1@provider.org>",
      attachment: {
        filename: "invite.ics",
        contentType: "text/calendar",
        data: textEncoder.encode("BEGIN:VCALENDAR\nEND:VCALENDAR"),
      },
    });
    const cfRes = await handleCloudflareInboundEmail(rawMsg, testEnv, undefined, {
      fetchFn: webhookFetch,
    });
    expect(cfRes.created).toBe(true);

    // 2. Resend webhook path
    const mockResend = createMockResendFetch({
      receivedEmails: {
        em_push_2: {
          id: "em_push_2",
          from: "Provider <hello@provider.org>",
          to: ["events@mail.example.com"],
          subject: "Resend Webhook Notice",
          text: "Event details",
          html: "<p>Event details</p>",
          message_id: "<rs-push-2@provider.org>",
        },
      },
    });
    const app = createApp({ resendFetchFn: mockResend.fetchFn, webhookFetchFn: webhookFetch });
    const resendBody = JSON.stringify({
      type: "email.received",
      data: { email_id: "em_push_2", from: "hello@provider.org", to: ["events@mail.example.com"] },
    });
    const rsRes = await app.fetch(
      new Request("http://localhost/api/webhooks/resend", {
        method: "POST",
        headers: await createSignedWebhookHeaders(resendBody, testEnv.RESEND_WEBHOOK_SECRET!),
        body: resendBody,
      }),
      testEnv,
    );
    expect(rsRes.status).toBe(200);

    expect(pushed).toEqual([
      { recipientAddress: "updates@mail.example.com", subject: "Upcoming Live Sessions", attachmentCount: 1 },
      { recipientAddress: "events@mail.example.com", subject: "Resend Webhook Notice", attachmentCount: 0 },
    ]);
  });

  it("supports address, domain, and since filters on GET /api/v1/threads without bypassing alias locks", async () => {
    const addrSales = await createAddress(env.DB, { email: "sales@mail.example.com", isDefault: true });
    await createAddress(env.DB, { email: "alerts@other.example.org" });

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO threads (id, subject, snippet, participants_json, recipient_address, folder, last_message_at, message_count, unread_count, created_at, updated_at)
         VALUES
         ('t-1', 'Old Sales', 's', '[]', 'sales@mail.example.com', 'inbox', '2026-11-01T10:00:00.000Z', 1, 1, '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z'),
         ('t-2', 'New Sales', 's', '[]', 'sales@mail.example.com', 'inbox', '2026-11-25T10:00:00.000Z', 1, 1, '2026-11-25T10:00:00.000Z', '2026-11-25T10:00:00.000Z'),
         ('t-3', 'Other Domain', 's', '[]', 'alerts@other.example.org', 'inbox', '2026-11-26T10:00:00.000Z', 1, 1, '2026-11-26T10:00:00.000Z', '2026-11-26T10:00:00.000Z')`,
      ),
    ]);

    const globalKey = await createAgentKey(
      env.DB,
      { name: "GlobalReader", scope: "read_only" },
      "https://postlet.example.com",
    );
    const scopedKey = await createAgentKey(
      env.DB,
      { name: "SalesOnly", scope: "read_only", allowedAddressId: addrSales.id },
      "https://postlet.example.com",
    );

    const testEnv = buildTestEnv();
    const app = createApp();

    const byDomainSince = await app.fetch(
      new Request(
        "https://postlet.example.com/api/v1/threads?domain=mail.example.com&since=2026-11-20T00:00:00.000Z",
        { headers: { Authorization: `Bearer ${globalKey.plaintextSecret}` } },
      ),
      testEnv,
    );
    expect(byDomainSince.status).toBe(200);
    const dJson = (await byDomainSince.json()) as { threads: Array<{ id: string }> };
    expect(dJson.threads.map((t) => t.id)).toEqual(["t-2"]);

    // Alias-scoped key cannot escape its lock via ?address= or ?domain=
    const escapeAttempt = await app.fetch(
      new Request(
        "https://postlet.example.com/api/v1/threads?address=alerts@other.example.org",
        { headers: { Authorization: `Bearer ${scopedKey.plaintextSecret}` } },
      ),
      testEnv,
    );
    const eJson = (await escapeAttempt.json()) as { threads: Array<{ id: string }> };
    expect(eJson.threads.map((t) => t.id).sort()).toEqual(["t-1", "t-2"]);
  });

  it("prunes expired inbound messages, R2 attachments, and empty threads when retention runs", async () => {
    const oldAttKey = "attachments/m-old/a1/doc.pdf";
    await env.ATTACHMENTS.put(oldAttKey, "old-bytes");

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO threads (id, subject, snippet, participants_json, recipient_address, folder, last_message_at, message_count, unread_count, created_at, updated_at)
         VALUES
         ('t-old', 'Old', 's', '[]', 'a@mail.example.com', 'inbox', '2026-09-01T00:00:00.000Z', 1, 1, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'),
         ('t-keep', 'Keep', 's', '[]', 'a@mail.example.com', 'inbox', '2026-11-30T00:00:00.000Z', 1, 1, '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')`,
      ),
      env.DB.prepare(
        `INSERT INTO messages (id, thread_id, direction, status, from_address, to_addresses_json, subject, text_body, html_body, created_at, updated_at)
         VALUES
         ('m-old', 't-old', 'inbound', 'received', 'x@ext.org', '["a@mail.example.com"]', 'Old', 'old', '', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'),
         ('m-keep', 't-keep', 'inbound', 'received', 'x@ext.org', '["a@mail.example.com"]', 'Keep', 'keep', '', '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')`,
      ),
      env.DB.prepare(
        `INSERT INTO attachments (id, message_id, r2_key, filename, content_type, size_bytes, created_at)
         VALUES ('a1', 'm-old', ?, 'doc.pdf', 'application/pdf', 9, '2026-09-01T00:00:00.000Z')`,
      ).bind(oldAttKey),
    ]);

    const result = await pruneOldInboundMessages(
      env.DB,
      env.ATTACHMENTS,
      30,
      new Date("2026-12-02T00:00:00.000Z"),
    );

    expect(result).toEqual({ deletedMessages: 1, deletedAttachments: 1 });
    expect(await env.ATTACHMENTS.get(oldAttKey)).toBeNull();
    const threads = await env.DB.prepare(`SELECT id FROM threads`).all<{ id: string }>();
    expect((threads.results ?? []).map((t) => t.id)).toEqual(["t-keep"]);
  });
});

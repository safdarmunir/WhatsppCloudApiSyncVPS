# Outbound webhooks (CloudVision → n8n / your system)

CloudVision can POST signed JSON events to an HTTPS endpoint you control, such as an
n8n **Webhook** node. This is unrelated to Meta's inbound webhook.

```
Meta ──► CloudVision (stores message) ──► outbound event + delivery rows (PostgreSQL)
                                              │ enqueue { deliveryId }
                                              ▼
                              outbound-webhook-delivery (BullMQ) ──► worker
                                              │ /internal/outbound-webhooks/deliveries/:id/attempt
                                              ▼
                        API: claim → re-check destination → sign → POST ──► n8n
```

The external HTTP request never happens inside the Meta webhook request or a user's API
call. PostgreSQL is the source of truth; if n8n or Redis is down, deliveries stay stored
and are retried.

## Events

| Type | Emitted when |
|---|---|
| `message.received` | An inbound WhatsApp message is stored. |
| `message.sent` | An outbound message is accepted by Meta (inbox reply, template send, campaign send). |
| `message.delivered` | Meta reports the message delivered (status transition). |
| `message.read` | Meta reports the message read. |
| `message.failed` | Meta rejects a send, or reports the message failed. |
| `webhook.test` | You press "send test" for one webhook. Never subscribable. |

Each transition emits at most once per message (a Meta retry, a replayed webhook or a
repeated status creates no second event). A status that skips a step (sent → read) emits
only the new status.

## Envelope

```json
{
  "version": "1",
  "id": "5b7f2e1c-8d1a-4f0e-9a4b-2c6d0e3f1a77",
  "type": "message.received",
  "createdAt": "2026-09-13T10:15:30.123Z",
  "data": {
    "organizationId": "…",
    "companyId": "…",
    "message": {
      "id": "…",
      "providerMessageId": "wamid.HBgM…",
      "conversationId": "…",
      "direction": "INBOUND",
      "type": "TEXT",
      "status": "RECEIVED",
      "text": "Hello!",
      "caption": null,
      "media": null,
      "templateId": null,
      "errorMessage": null,
      "createdAt": "2026-09-13T10:15:29.000Z",
      "sentAt": null,
      "deliveredAt": null,
      "readAt": null,
      "failedAt": null,
      "contact": { "id": "…", "waId": "15551234567", "phone": "+15551234567", "displayName": "Jane" }
    }
  }
}
```

`media` is `{ "id", "mimeType", "filename" }` for image/audio messages (the id is a Meta
media id, not a URL). `errorMessage` is set only for `FAILED` messages.

`webhook.test` data: `{ "organizationId", "companyId", "webhookId", "message": "CloudVision webhook test" }`.

## Headers

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `CloudVision-Webhooks/1.0` |
| `X-CloudVision-Event-Id` | The envelope `id`. Identical on every retry. |
| `X-CloudVision-Event-Type` | The envelope `type`. |
| `X-CloudVision-Delivery-Id` | This event → this webhook. |
| `X-CloudVision-Timestamp` | Unix seconds when this attempt was signed. |
| `X-CloudVision-Signature` | `v1=<hex>` |

## Verifying the signature

Your webhook's secret (`whsec_…`) is shown **once**, when the webhook is created or its
secret is rotated.

```
signedPayload = X-CloudVision-Timestamp + "." + rawBody
signature     = "v1=" + hex( HMAC-SHA256( key = secret (UTF-8), message = signedPayload ) )
```

- Use the **raw request body bytes**, exactly as received. Re-serializing parsed JSON
  produces different bytes and will not verify.
- Compare in constant time.
- Reject timestamps more than 5 minutes from your clock to limit replay.
- The header may contain several space-separated `v1=` values; accept if any matches.

Node.js:

```js
const crypto = require('node:crypto');

function verify(secret, rawBody, timestamp, signatureHeader) {
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = 'v1=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return signatureHeader.split(/[\s,]+/).some((candidate) =>
    candidate.length === expected.length && crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(expected)));
}
```

The reference implementation is `verifyOutboundWebhookSignature` in
`packages/shared/src/outbound-webhooks.ts`.

## Delivery guarantees and retries

- **At least once.** A consumer can receive the same event more than once (e.g. it
  processed the request but the response was lost). **Deduplicate on
  `X-CloudVision-Event-Id` (= payload `id`).**
- Respond with any `2xx` within **10 seconds** to acknowledge.
- Attempts: immediately, then after **1 minute, 5 minutes, 30 minutes and 2 hours**
  (5 attempts total), then the delivery is `FAILED`. Retries are scheduled in the database
  and picked up by a sweep that runs every minute, so a retry may run up to a minute late.
- **Retried:** network errors, timeouts, `408`, `429`, `5xx`.
- **Not retried (`FAILED` immediately):** other `4xx` (`400`, `401`, `403`, `404`, `410`, …)
  and any `3xx`. **Redirects are never followed.**
- A disabled or deleted webhook receives nothing new; its not-yet-sent deliveries are
  `CANCELLED`.
- A `FAILED` or `CANCELLED` delivery can be retried manually; it keeps the same event id and
  body and gets a fresh attempt budget.

Delivery statuses: `PENDING`, `PROCESSING`, `RETRYING`, `DELIVERED`, `FAILED`, `CANCELLED`.

## Plan availability and downgrades

Webhooks require a workspace subscription in good standing (`ACTIVE`, `TRIALING`,
`PAST_DUE`) on a plan with `webhooksEnabled`, and the number of configured (non-deleted)
webhooks is capped by the plan's `webhookSubscriptionLimit`. Creating, enabling, testing
and retrying require the entitlement; listing, editing, disabling and deleting always work.

If a workspace loses the entitlement (plan change, suspension):

- webhook configuration and delivery history are kept — nothing is deleted or switched off;
- no events are created while it lasts (they are not queued for later);
- deliveries created before the change are `CANCELLED` when their attempt comes up, not sent;
- after a downgrade to a smaller limit, only the oldest active webhooks (up to the new limit)
  receive events.

When the entitlement returns, active webhooks receive new events again automatically, and
cancelled deliveries can be retried manually.

## Destination rules (SSRF protection)

In production a webhook URL must:

- use `https://`, with no `user:password@` credentials;
- use a public hostname (not `localhost`, `*.localhost`, `*.local`, `*.internal`,
  single-label names such as `api`) or a public IP;
- resolve **only** to public addresses — loopback, RFC 1918, carrier-grade NAT,
  link-local/cloud metadata (`169.254.169.254`, `fd00:ec2::254`, Azure `168.63.129.16`),
  unique-local/link-local IPv6, IPv4-mapped IPv6, NAT64, 6to4, documentation and
  multicast ranges are all rejected.

The check runs when the URL is saved **and again on every delivery attempt**, and the
request connects to exactly the address that was checked (so DNS rebinding cannot redirect
it). A destination that now resolves privately fails permanently; a DNS resolution failure
is retried.

For local development only, `OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS=true` permits
`http://` and private/loopback destinations. The API refuses to start with it in production
and `docker-compose.production.yml` hardcodes `false`.

## API (session auth, permission `webhooks:manage` — Company Admin and above, plan entitlement as above)

Through the web app's BFF these are under `/api/backend/…`.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/outbound-webhooks` | `{ url, events: [...], description?, isActive? }` → `201 { webhook, secret }` (secret shown once) |
| `GET` | `/outbound-webhooks` | `{ webhooks }` |
| `GET` | `/outbound-webhooks/:id` | `{ webhook }` |
| `PATCH` | `/outbound-webhooks/:id` | any of `url`, `events`, `description`, `isActive` |
| `DELETE` | `/outbound-webhooks/:id` | soft delete; history kept |
| `POST` | `/outbound-webhooks/:id/rotate-secret` | `{ webhook, secret }` (shown once) |
| `POST` | `/outbound-webhooks/:id/test` | `202 { eventId, deliveryId }` — queued through the normal pipeline |
| `GET` | `/outbound-webhook-deliveries?subscriptionId=&status=&limit=` | recent deliveries (max 100) |
| `GET` | `/outbound-webhook-deliveries/:id` | adds `responseBodyPreview` and the `payload` |
| `POST` | `/outbound-webhook-deliveries/:id/retry` | `FAILED`/`CANCELLED` only |

Every row is scoped to the caller's organization + company; another tenant's ids return 404.

## Manual test with n8n

### Local n8n (development stack)

1. Start n8n: `docker run -it --rm -p 5678:5678 docker.n8n.io/n8nio/n8n`, open
   http://localhost:5678.
2. New workflow → add a **Webhook** node: HTTP Method `POST`, Path `cloudvision`,
   Respond `Immediately`. Click **Listen for test event**. Copy the **Test URL**
   (`http://localhost:5678/webhook-test/cloudvision`).
3. Allow private destinations for local testing only: set
   `OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS=true` in `.env` and restart the API
   (and worker). From inside Docker, `localhost` is the container itself — use
   `http://host.docker.internal:5678/webhook-test/cloudvision` when the API runs in Docker,
   or `http://localhost:5678/...` when it runs on the host (`npm run dev:api`).
4. Log in to CloudVision as a Company Admin and create the webhook (browser devtools
   console on the app, which sends your session cookie and Origin):

   ```js
   const res = await fetch('/api/backend/outbound-webhooks', {
     method: 'POST',
     headers: { 'content-type': 'application/json' },
     body: JSON.stringify({
       url: 'http://host.docker.internal:5678/webhook-test/cloudvision',
       events: ['message.received', 'message.sent', 'message.delivered', 'message.read', 'message.failed'],
       description: 'n8n local',
     }),
   });
   const created = await res.json();
   console.log(created.webhook.id, created.secret); // store the secret now — it is not shown again
   ```

5. Send a test event:

   ```js
   await fetch(`/api/backend/outbound-webhooks/${created.webhook.id}/test`, { method: 'POST' }).then((r) => r.json());
   ```

   n8n shows one execution. Expected headers (n8n lower-cases them):
   `x-cloudvision-event-id`, `x-cloudvision-event-type: webhook.test`,
   `x-cloudvision-delivery-id`, `x-cloudvision-timestamp`, `x-cloudvision-signature: v1=…`.
   Expected body: the `webhook.test` envelope above.

6. Check the delivery: `GET /api/backend/outbound-webhook-deliveries?subscriptionId=<id>` →
   `status: "DELIVERED"`, `responseStatus: 200`. (The `webhook-test` URL only accepts one
   request per "Listen" click; a second one gets `404` → `FAILED`, which is the expected
   non-retry behaviour.)

7. Optional signature check inside n8n: in the Webhook node enable **Options → Raw Body**,
   then add a **Code** node:

   ```js
   const crypto = require('crypto'); // self-hosted: NODE_FUNCTION_ALLOW_BUILTIN=crypto
   const secret = 'whsec_…';
   const item = $input.first();
   const raw = Buffer.from(item.binary.data.data, 'base64').toString('utf8');
   const ts = item.json.headers['x-cloudvision-timestamp'];
   const expected = 'v1=' + crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
   const ok = item.json.headers['x-cloudvision-signature'].split(/[\s,]+/).includes(expected)
     && Math.abs(Date.now() / 1000 - Number(ts)) <= 300;
   if (!ok) throw new Error('Invalid CloudVision signature');
   return [{ json: JSON.parse(raw) }];
   ```

   The binary property name and the `crypto` allowance vary by n8n version and settings;
   check the Webhook node's output panel for where the raw body lands. Verify against
   those raw bytes, never against `JSON.stringify($json.body)`.

   Deduplicate downstream on `x-cloudvision-event-id`.

8. Real message: switch the webhook to the production URL once the workflow is active
   (`PATCH /api/backend/outbound-webhooks/<id>` with
   `{ "url": "http://host.docker.internal:5678/webhook/cloudvision" }`), activate the
   workflow, then send a WhatsApp message to the connected business number. n8n receives
   `message.received` with `data.message.text` and `data.message.contact.phone`. Reply from
   the CloudVision inbox to see `message.sent`, then `message.delivered` / `message.read`
   as Meta reports them.

### Production n8n

Use the n8n production webhook URL (`https://<n8n-host>/webhook/cloudvision`); it must be
public HTTPS. Leave `OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS` unset/false.

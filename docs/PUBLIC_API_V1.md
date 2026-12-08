# CloudVision Public API — v1

Send WhatsApp messages and read contacts/conversations from your own systems (n8n, a CRM,
your app). Call the **API hostname** directly, e.g. `https://api.<your-domain>/v1/...`.
Do not call it through the web app (`/api/backend/...`) — that path refuses `/v1`.

Receiving events (incoming messages, delivery status) uses outbound webhooks — see
[OUTBOUND_WEBHOOKS.md](OUTBOUND_WEBHOOKS.md).

## Availability

The public API and webhooks are plan features. A workspace can use them only when:

1. its subscription is `ACTIVE`, `TRIALING` or `PAST_DUE` (grace), and
2. its plan has `apiAccessEnabled` (API) / `webhooksEnabled` (webhooks).

Pending approval, rejected, suspended, cancelled or plan-less workspaces get `403`.
Seeded defaults (applied at deploy with
`docker compose -f docker-compose.production.yml run --rm --no-deps api node packages/database/dist/seed-plans.js`;
change them in `packages/database/src/seed-plans.ts`):

| Plan | API | API requests / month | Webhooks | Webhook limit |
|---|---|---|---|---|
| Starter | no | 0 | no | 0 |
| Professional | yes | 10,000 | yes | 2 |
| Business | yes | 100,000 | yes | 10 |
| Enterprise | yes | 1,000,000 | yes | 50 |

## Authentication

Create a key in CloudVision (Company Admin or above) — `POST /api-keys` with your session:

```json
{ "name": "n8n production", "scopes": ["messages:send", "contacts:read"], "expiresAt": "2027-01-01T00:00:00Z" }
```

The response contains `key` (`cv_live_…`) **once**. CloudVision stores only a SHA-256 hash
and cannot show it again. Send it on every request:

```
Authorization: Bearer cv_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

- Keys belong to the workspace, not to a person, and act only within that workspace.
  No header, body field or query parameter can select a different workspace.
- Never put a key in a URL. Keys in query strings are ignored.
- Management (session only): `GET /api-keys`, `GET /api-keys/:id`,
  `PATCH /api-keys/:id` (`name`, `scopes`, `isActive`), `POST /api-keys/:id/revoke`
  (permanent), `POST /api-keys/:id/rotate` (new secret, old one stops immediately),
  `GET /api-keys/usage` (plan, limits, this month's usage).

## Scopes

| Scope | Allows |
|---|---|
| `messages:send` | `POST /v1/messages/text` |
| `templates:send` | `POST /v1/messages/template` |
| `contacts:read` | `GET /v1/contacts` |
| `conversations:read` | `GET /v1/conversations` |

A key has only the scopes you grant.

## Errors

Every error has the same shape:

```json
{ "error": { "code": "customer_service_window_closed", "message": "…", "requestId": "…", "details": {} } }
```

| Status | `code` | Meaning |
|---|---|---|
| 400 | `validation_error` | Invalid body/query (`details.issues`). Unknown fields are rejected. |
| 400 | `invalid_idempotency_key`, `invalid_cursor` | |
| 401 | `invalid_api_key` | Missing, malformed, unknown, disabled, expired or revoked key (one message for all). |
| 403 | `insufficient_scope` | The key lacks the route's scope. |
| 403 | `api_access_not_in_plan` | The plan does not include the API. |
| 403 | `workspace_not_active` | Subscription pending, rejected, suspended, cancelled or missing. |
| 404 | `template_not_found` | No such template in this workspace. |
| 409 | `idempotency_key_reused` | Same `Idempotency-Key`, different request. |
| 409 | `whatsapp_not_connected` | No connected WhatsApp number. |
| 422 | `customer_service_window_closed` | Free-form text outside the 24-hour window — send a template. |
| 422 | `template_not_approved`, `invalid_template_parameters` | |
| 422 | `send_failed` | WhatsApp rejected the message (`details.messageId`). |
| 429 | `rate_limited` | Per-key short window exceeded (`Retry-After`). |
| 429 | `monthly_quota_exceeded` | Plan's monthly request allowance used. |
| 429 | `too_many_failed_attempts` | Too many failed authentications from your address. |
| 500 | `internal_error` | |

## Rate limits and usage

- **Per key:** 120 requests per 60-second window (fixed window, shared across all API
  servers). Headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
  (Unix seconds). Limits are per key, not per IP.
- **Per workspace per month:** the plan's `monthlyApiRequestLimit`, counted per **calendar
  month in UTC** across all the workspace's keys. Every authenticated, authorized request
  counts (including ones that then fail validation); rejected authentication and
  rate-limited requests do not. Headers: `X-Monthly-Quota-Limit`,
  `X-Monthly-Quota-Remaining`, `X-Monthly-Quota-Reset` (Unix seconds, next month start UTC).
- **Failed authentication:** 60 failures per minute from one address → `429` for that
  address until the window ends.

## Idempotency

Send `Idempotency-Key: <1–255 visible ASCII chars>` on `POST` send requests (a UUID, or a
value derived from what triggered the send, e.g. `reply-<webhook event id>`).

- Same workspace + same key + same request → the message is sent **once**; retries return
  the original message with `200` and `Idempotent-Replayed: true` (a failed send replays
  the same `422 send_failed`).
- Same key with a different request (or a different endpoint) → `409 idempotency_key_reused`.
- The comparison uses the normalized request (`923…` and `+923…` are the same number;
  surrounding whitespace in text is ignored).
- Keys are kept indefinitely; do not reuse them for different messages.
- Without the header, every request is a new send.

## Send a text message

`POST /v1/messages/text` — scope `messages:send`

```json
{ "to": "923001234567", "text": "Hello!", "contactName": "Ali" }
```

- `to`: international number, with or without `+`.
- Only inside the 24-hour customer-service window (the contact messaged you in the last
  24 hours); otherwise `422 customer_service_window_closed`.
- `contactName` only names a contact that does not exist yet.

`200`:

```json
{
  "data": {
    "id": "…", "status": "SENT", "direction": "OUTBOUND", "type": "TEXT",
    "to": "+923001234567", "text": "Hello!", "templateId": null,
    "providerMessageId": "wamid.…", "conversationId": "…", "contactId": "…",
    "errorMessage": null, "createdAt": "…", "sentAt": "…"
  }
}
```

Later status changes (`delivered`, `read`, `failed`) arrive as webhooks.

## Send a template

`POST /v1/messages/template` — scope `templates:send`

```json
{
  "to": "923001234567",
  "templateId": "b3c6…",
  "bodyParameters": ["Ali", "PKR 7,500"],
  "headerParameter": "October offer",
  "buttonParameters": [{ "index": 0, "type": "url", "payload": "ref-42" }]
}
```

- `templateId` is a CloudVision template id in this workspace; it must be `APPROVED`.
- `bodyParameters` fill `{{1}}`, `{{2}}`, … in order and must match the template's count.
- Allowed outside the 24-hour window. Response: same message object (`type: "TEMPLATE"`).

## List contacts

`GET /v1/contacts?limit=25&cursor=…&phone=923001234567` — scope `contacts:read`

```json
{
  "data": [
    { "id": "…", "waId": "923001234567", "phone": "+923001234567", "name": "Ali", "email": null,
      "companyName": null, "city": null, "tags": [], "lastMessageAt": "…", "createdAt": "…", "updatedAt": "…" }
  ],
  "pagination": { "limit": 25, "hasMore": true, "nextCursor": "eyJ0Ijoi…" }
}
```

Newest first. `limit` 1–100 (default 25). Pass `nextCursor` as `cursor` for the next page
until `hasMore` is `false`. `phone` is an exact match.

## List conversations

`GET /v1/conversations?limit=25&cursor=…&status=open` — scope `conversations:read`

```json
{
  "data": [
    {
      "id": "…", "status": "open",
      "contact": { "id": "…", "waId": "923001234567", "phone": "+923001234567", "name": "Ali" },
      "unreadCount": 1, "lastMessageAt": "…", "lastInboundAt": "…",
      "customerServiceWindow": { "open": true, "expiresAt": "…" },
      "archived": false, "createdAt": "…", "updatedAt": "…"
    }
  ],
  "pagination": { "limit": 25, "hasMore": false, "nextCursor": null }
}
```

Newest conversations first; no message history. (`GET /v1/conversations/:id/messages` is a
likely next endpoint.)

## Example: reply to "price" with n8n

1. **Webhook** node (POST) ← CloudVision webhook with event `message.received`
   (see OUTBOUND_WEBHOOKS.md; optionally verify `X-CloudVision-Signature`).
2. **IF** node: `{{ $json.body.type }}` equals `message.received` AND
   `{{ $json.body.data.message.text.toLowerCase().trim() }}` equals `price`.
3. **HTTP Request** node:
   - Method `POST`, URL `https://api.<domain>/v1/messages/text`
   - Header `Authorization`: `Bearer cv_live_…` (store it as an n8n credential)
   - Header `Idempotency-Key`: `reply-{{ $json.body.id }}`
   - JSON body: `{ "to": "{{ $json.body.data.message.contact.phone }}", "text": "Our price is PKR 7,500/month." }`

Using the webhook event id as the idempotency key means a re-run or duplicate execution of
the workflow never sends the reply twice.

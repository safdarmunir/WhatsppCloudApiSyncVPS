# Runbook — Encryption Key Custody & Recovery

**Audience:** whoever holds production access to CloudVision.
**Read this before the first production deploy, not during an incident.**

---

## 1. Why this document exists

CloudVision encrypts every tenant's WhatsApp credentials at rest with
`CREDENTIAL_ENCRYPTION_KEY` (AES-256-GCM, see
`packages/shared/src/encryption.ts`). What is encrypted with it:

| Column | Contents |
|---|---|
| `whatsapp_connections.encrypted_access_token` | The tenant's Meta access token |
| `whatsapp_connections.webhook_verify_token_encrypted` | Per-tenant webhook verify token (manual setup) |
| `whatsapp_connections.encrypted_registration_pin` | Two-step verification PIN |

Ciphertext is additionally bound to `companyId:connectionId:purpose` as AES-GCM
associated data, so a value cannot be moved between tenants or fields.

> ### The single most important fact in this repository
>
> **Losing `CREDENTIAL_ENCRYPTION_KEY` is an unrecoverable data-loss event.**
>
> There is no escrow inside the application, no recovery code, no derivation
> from anything else. A database backup restored without the matching key
> gives you every row *except* a usable WhatsApp connection for any tenant.
> Every customer would have to re-run Embedded Signup or re-enter manual
> credentials.
>
> **A database backup and the key are two separate artifacts. Backing up one
> without the other is not a backup.**

---

## 2. Custody rules

1. **Never committed.** `.gitignore` matches `.env*` (with `.env.example` the
   sole exception). Verified in Phase 1.
2. **Never in an image.** `.dockerignore` matches `.env*`; the Phase 1 build
   context check confirmed only `.env.example` reaches the daemon.
3. **Never logged.** `packages/shared/src/encryption.ts` never logs key,
   plaintext or ciphertext; the Phase 3 JSON logger additionally redacts any
   field whose key matches `/encryption_key|secret|token|credential|…/i`.
4. **Never printed by tooling.** `scripts/preflight.sh` validates the key's
   *format* and reports pass/fail only — it never echoes the value.
5. **Supplied only through the environment** (or a secret manager) at
   container start. `docker-compose.production.yml` requires it via
   `${CREDENTIAL_ENCRYPTION_KEY:?...}` and fails the deploy if absent.

### Format
Base64 of exactly 32 random bytes. Validated at boot by `apps/api/src/env.ts`,
which refuses to start on a malformed key. Generate with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

---

## 3. Where the key must live

Store **at least two independent copies**, neither of them on the VPS that
runs the database:

| Copy | Location | Purpose |
|---|---|---|
| Primary | Password manager / secret manager entry named `CloudVision — CREDENTIAL_ENCRYPTION_KEY (production)` | Day-to-day operator retrieval |
| Secondary | Sealed offline copy (printed or on encrypted removable media) held by a second person | Survives loss of the password manager account |
| Working | `.env` on the VPS, mode `0600`, owned by the deploy user | What the containers actually read |

Do **not** put the key in: the repository, the backup bucket, a CI variable
that logs its environment, a chat message, or a ticket.

> **Rule of thumb:** if an attacker who steals the backup archive would also
> get the key, the encryption is decorative.

The same rule applies to `BACKUP_ENCRYPTION_PASSPHRASE` (which protects the
database backups themselves) — store it beside the credential key, and
**never in the backup destination**.

---

## 4. Recovery — how production obtains the key

### 4.1 Normal redeploy (key is known)
1. Retrieve from the password manager.
2. Place in `/opt/cloudvision/.env` as `CREDENTIAL_ENCRYPTION_KEY=…`, `chmod 600`.
3. `./scripts/preflight.sh` → confirms format and provider without printing it.
4. Deploy. The API refuses to boot if the key is missing or malformed.

### 4.2 Host rebuilt, key still held
Same as 4.1. Restore the database from backup **and** supply the same key.
Connections decrypt normally; no customer action needed.

### 4.3 Key lost — DISASTER RECOVERY
Declare an incident. There is no technical recovery path.

1. Restore the database as usual (all non-credential data is intact).
2. Generate a **new** key and deploy with it.
3. Every existing `whatsapp_connections` row is now undecryptable. Decide per
   tenant:
   - preferred: ask the tenant to re-run Embedded Signup (self-service, no
     support involvement beyond a prompt);
   - manual-setup tenants must re-enter credentials, which now also requires
     passing the Phase 1 Meta ownership verification.
4. Communicate: inbound messages continue to arrive and be stored, but
   **outbound sending is down per tenant until they reconnect**.
5. Post-incident: fix custody (§3) before resuming normal operation.

> Attempting to "repair" rows by clearing `encrypted_access_token` is
> acceptable and non-destructive to message history — the columns are
> nullable and `getConnectionWithDecryptedToken` already fails closed with
> "This company has no stored WhatsApp credentials yet."

---

## 5. Rotation

Rotation is **not** performed in development and **was not performed in any
phase of this work**. When it becomes necessary (suspected exposure, staff
change, policy), it is a scheduled maintenance operation:

### Why it is not a config change
Ciphertext carries `keyVersion` in its metadata but the application currently
resolves exactly one key. Changing the key without re-encrypting makes every
existing connection undecryptable — identical to §4.3.

### Required procedure
1. **Backup first** (`./scripts/backup/backup-database.sh`) and verify it.
2. Put the platform in maintenance (stop `api` and `worker`; no sends, no
   webhook processing).
3. Run a re-encryption job that, for every `whatsapp_connections` row:
   decrypt with the old key → re-encrypt with the new key, preserving the
   `companyId:connectionId:purpose` associated data → write ciphertext,
   metadata and `keyVersion` in one transaction.
   *This job does not exist yet — it must be written and rehearsed against a
   restored copy before being run in production.*
4. Swap `CREDENTIAL_ENCRYPTION_KEY`, restart, verify a real send per tenant.
5. Retain the old key in escrow for at least one full backup retention period
   (default 14 days) — **older backups are still encrypted under it**, and a
   restore from before the rotation needs it.

> **Backup/key pairing:** a restore always needs the credential key that was
> current *at the time that backup was taken*. Label escrowed keys with the
> date range they cover.

---

## 6. Verification checklist

Run before the first production deploy, and after any change to secret handling:

- [ ] `git check-ignore .env` → ignored
- [ ] `grep -rn "CREDENTIAL_ENCRYPTION_KEY" --include=*.ts apps packages` → only
      reads from env/config, no literal value
- [ ] Build context check (Phase 1 method): only `.env.example` present
- [ ] `docker run --rm --entrypoint sh <api-image> -c 'ls -a /app | grep -c "^\.env$"'` → `0`
- [ ] Key present in **two** independent stores, neither on the VPS
- [ ] `BACKUP_ENCRYPTION_PASSPHRASE` stored separately from the backup destination
- [ ] A restore rehearsal has been completed (`scripts/backup/test-restore.sh`)

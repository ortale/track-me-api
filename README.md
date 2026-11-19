# Track Me API

Node.js and TypeScript API for Track Me and the public portfolio contact form. The contact feature uses the existing Express, Zod and CORS stack; email delivery is handled by Resend.

## Local development

Use Node.js 22.12+ or 24.x and Docker Compose v2. Copy `.env.example` to `.env`, set distinct local MySQL app and root passwords, update `DATABASE_URL`, and configure the JWT signing key described below. Use the same app credentials in both places. Percent-encode the username and password inside the URL if they contain reserved characters. Use a plain TCP URL of the form `mysql://user:password@host:port/database` for this local setup. Keep `.env` private.

```sh
npm ci
docker compose up -d --wait mysql
mkdir -p .mysql
docker compose cp mysql:/var/lib/mysql/public_key.pem .mysql/public_key.pem
npm run prisma:deploy
npm run prisma:generate
npm run dev
```

The API listens on port 3000 by default. The development database listens on `127.0.0.1:3306`. If that port is occupied, change `MYSQL_PORT` and the URL port together. Compose uses a persistent named volume. The MySQL image applies its initialization credentials when it creates the data directory. To change credentials for an existing volume, change the MySQL accounts directly or recreate a disposable volume.

### Local MySQL RSA key provisioning and rotation

MySQL keeps its default `caching_sha2_password` authentication. The app pins the public half of the key pair MySQL uses for full password authentication. Run the copy command above from the same local Compose project that publishes the database port in `DATABASE_URL`. You can check the port and compare the copied bytes with the file in that service:

```sh
docker compose port mysql 3306
docker compose exec -T mysql cat /var/lib/mysql/public_key.pem | cmp - .mysql/public_key.pem
```

Copy only the server's public key through the local Docker CLI. The private key stays in the MySQL volume. Never generate a separate client-side RSA key or accept a key offered by an unverified TCP endpoint. When replacing the volume or rotating the server key pair, start MySQL with the new pair, repeat the copy and comparison, then run the cold-cache test below. Keep this RSA-only TCP configuration on loopback because it protects the password exchange but leaves queries unencrypted.

For non-loopback database hosts, the app requires TLS and verifies the certificate chain and hostname. Set `MYSQL_TLS_CA_FILE` for a private CA, or leave it empty to use Node's default CA trust. Setting the CA file also selects verified TLS on loopback. Use a database hostname that matches the certificate. The Prisma CLI config also enforces `sslaccept=strict` for non-loopback database and shadow URLs. Add Prisma's `sslcert` URL option when the CLI needs a private CA. Keep TLS and RSA key material out of Git.

The database and driver use UTF8MB4. Prisma stores timestamps as `DATETIME(3)`, with UTC on both the driver sessions and the server clock. Send ISO 8601 timestamps with a UTC indicator or explicit offset to avoid local-time ambiguity. Compose caps the container at 1 GiB, with a 256 MiB InnoDB buffer pool and at most 50 server connections. The health check authenticates over TCP using the container's CA. Each API process caps its pool at five connections. For a future VPS deployment, omit the database port mapping and use a private network or same-host loopback access.

### Prisma migrations

Use `npm run prisma:deploy` to apply checked-in migrations to an empty MySQL database and `npx prisma migrate status` to check migration history.

To author migrations, provision a separate local shadow database once. With the example account name, open `docker compose exec mysql mysql -u root -p`, enter the local root password at the prompt, and run:

```sql
CREATE DATABASE track_me_shadow CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON track_me_shadow.* TO 'track_me'@'%';
```

Point `SHADOW_DATABASE_URL` at `track_me_shadow` using the app credentials. Prisma clears the shadow schema when replaying migrations. Give it a dedicated database. After changing the Prisma schema, run `npm run prisma:migrate -- --name describe_change`, then `npm run prisma:generate`. Generate the client after a clean checkout before running TypeScript or starting the app.

### Tests and build

```sh
npm run typecheck
npx prisma validate
npm test
npm run build
```

The automated tests cover the public contact endpoint, HTTP shutdown, and JWT validation. The MySQL integration suite also checks registration, login, session rotation and rollback, rate limits, and cross-user access. To run it, create a disposable local database ending in `_test` and a separate password-protected account. Use the local MySQL root prompt and substitute a new test password for the placeholder:

```sql
CREATE DATABASE track_me_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'track_me_test_runner'@'%' IDENTIFIED WITH caching_sha2_password BY 'YOUR_TEST_PASSWORD';
GRANT ALL PRIVILEGES ON track_me_test.* TO 'track_me_test_runner'@'%';
```

Set `MYSQL_TEST_DATABASE_URL` in your shell to the test account's database URL using the published loopback port, then run:

```sh
DATABASE_URL="$MYSQL_TEST_DATABASE_URL" npm run prisma:deploy
npm run test:mysql
```

For the cold-cache regression, run the following command from the repository root against your local development Compose service. It restarts MySQL and waits for the health check before creating a fresh Prisma connection. The test account must differ from the health-check account so the probe cannot warm the test account's cache.

```sh
MYSQL_TEST_RESTART_COMPOSE=1 npm run test:mysql
```

The integration test uses the application’s Prisma client and checks password authentication, journey operations, millisecond UTC round trips, Unicode, ownership queries, foreign keys and cascades. Keep other clients that use the test account disconnected during the restart.

### Authentication integration coverage

`npm test` runs the automated suite without MySQL. Its contact and Resend cases use controlled delivery or HTTP doubles. `npm run test:mysql` runs the database regressions and the full registration-to-deletion lifecycle against the migrated disposable MySQL database. The lifecycle test starts the actual Express entry point in a child process, calls the mounted endpoints over loopback HTTP, and uses real Prisma queries, JWTs, and Argon2. Only outbound email transport is intercepted. The test inspects the Resend SDK request, extracts the issued links, and checks captured API output for test credentials. No email is sent externally.

Review the [production readiness gates](docs/auth-api.md#production-readiness) before exposing authentication publicly.

### Reset a disposable local database

`npx prisma migrate reset` deletes data in the database selected by `DATABASE_URL` and reapplies checked-in migrations. Check that the URL points at your disposable local database before confirming. Run `npm run prisma:generate` afterward.

To wipe the whole Compose database volume, including manual shadow and test schemas, run `docker compose down --volumes`. Then repeat the local startup and migration steps.

See the [journey lifecycle API](docs/journey-lifecycle.md) for v2 creation, transitions, and v1 compatibility.

## Database cutover and authentication

Phase 1A starts with a fresh MySQL schema. Switch PostgreSQL connection strings to MySQL and apply the migrations. On an existing Phase 1A MySQL database, the authentication migration preserves legacy account IDs and their journey ownership. Legacy accounts have no local credentials. Registering the same email creates a separate account and grants no ownership of legacy journeys. Supabase-issued bearer tokens are rejected. Use a backend-issued bearer token for profile and journey routes.

For local setup, generate each HS256 key with `openssl rand -base64 32`. Enter the result privately in the `JWT_KEYS` JSON object in `.env`, keyed by the ID in `JWT_ACTIVE_KEY_ID` (for example, `v1`). Keep issuer and audience consistent across API instances. The API validates the key ring on startup. To rotate, distribute the new key to all instances before switching the active ID. Keep the previous key available for verification for at least 15 minutes after its last issuance. Every holder of an HS256 key can sign tokens, so keep the ring restricted to trusted API instances.

Login issues a 15-minute access token and an opaque refresh token for a device session. Sessions expire after 30 days without refresh or 90 days after login. Refresh rotates the token, and reuse of a rotated token within its lifetime revokes the device's session. Logout, device removal, and logout-all invalidate the affected access and refresh tokens. Clients upgrading from Phase 1B.1 must sign in again.

See the [authentication API reference](docs/auth-api.md) for endpoints, errors, concurrent refresh behavior, and mobile storage.

Email addresses are trimmed and lowercased. New and existing unverified local accounts must verify before login or continued session use. Configure account email delivery as described below. A non-null `disabledAt` blocks login and protected requests. Duplicate registrations leave existing accounts unchanged and return the same status and body as new registrations. The registration response does not include account details.

Registration and login use 15-minute IP and normalized-email quotas. Each in-memory store caps its keys and rejects new keys until the next window when full. Counters reset on restart and are per process. Password hashing accepts at most four concurrent operations per process. Use shared, expiring counters and an edge rate limit before exposing multiple API instances. Keep Prisma query debugging and proxy request-body and authorization-header logging disabled in environments that handle real credentials.

Auth rate limits use the socket peer by default. Enable `AUTH_TRUST_PROXY=true` only behind a single, same-host Caddy or Nginx instance. In this mode the API binds to `127.0.0.1` and uses a single valid `X-Forwarded-For` address only from a loopback socket. Configure the proxy to overwrite the header with the peer address rather than append incoming values. In a Caddy `reverse_proxy` block use `header_up X-Forwarded-For {remote_host}`. In a direct-edge Nginx location use `proxy_set_header X-Forwarded-For $remote_addr;`. For a CDN or multiple proxy hops, review the trust chain separately before enabling forwarded-IP limits.

The session and token tables are indexed for expiry checks. There is no background cleanup job for expired rows.

### Account email delivery

Use `RESEND_API_KEY` with a verified `AUTH_EMAIL_FROM` sender, plus `AUTH_VERIFY_EMAIL_URL` and `AUTH_RESET_PASSWORD_URL` for your first-party verification and reset pages. Use HTTPS except for loopback HTTP in development. Omit query strings and fragments from the configured URLs. The email links carry tokens in the fragment, which the client page must read and submit in JSON to the API. The API does not serve these pages. Keep analytics and link tracking off credential-bearing flows.

For local email testing, configure loopback pages and an authorized Resend recipient. The automated MySQL suite injects a fake sender and needs no Resend credentials. Without valid account email settings, delivery stays disabled and registration leaves new accounts pending verification. Resend verification after configuring delivery.

## Portfolio contact endpoint

`POST /api/v1/contact` accepts JSON with `name`, `email`, `subject`, `message`, and the optional `website` honeypot field. It is public and does not use Track Me authentication. The server trims and validates the visible fields, enforces their maximum lengths, rejects header line breaks, and returns `400` for invalid input, `429` when rate-limited, `201` on delivery, or `503` when email delivery is unavailable.

The recipient and sender addresses are read from backend configuration. The visitor's validated address is set as Reply-To. HTML content is escaped, and the email also includes a plain-text body. Message contents and email addresses are not written to application logs.

## Environment variables

- `RESEND_API_KEY`: private Resend key. Configure only in the backend environment; leave empty until the sending domain is verified.
- `CONTACT_EMAIL_TO`: recipient address (defaults to `ortale22@gmail.com`).
- `CONTACT_EMAIL_FROM`: verified sender address (defaults to `website@mail.devortale.co.uk`).
- `CONTACT_CORS_ORIGINS`: comma-separated origins allowed to call this endpoint (defaults to `https://devortale.co.uk`). Add `http://localhost:4321` only for local development.
- `CORS_ORIGIN`: existing Track Me API CORS setting. The contact endpoint uses its separate allowlist.

The contact limiter allows five requests per client IP in a 15-minute window using in-memory state. If the API is scaled across multiple instances, use a shared store before relying on the limit as a service-wide control.

The `mail.devortale.co.uk` domain must be verified in Resend and the API key configured in the backend host before real email delivery can work. No production host or DNS settings are changed by this repository.

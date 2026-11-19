# Authentication API

All paths below are relative to `/api/v1/auth`. Send JSON bodies with `Content-Type: application/json`. Use HTTPS outside local development. Auth responses are marked `Cache-Control: no-store`.

| Method and path        | Credentials and body                                                                           | Successful response                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /register`       | JSON `{ email, password }`                                                                     | `202` with `{ "message": "Registration request accepted" }`, including for existing emails.                                                      |
| `POST /login`          | JSON `{ email, password, deviceName? }`. The optional device label is at most 100 characters.  | `200` with a token pair. Requires verified email. Each successful login creates a separate device session.                                       |
| `POST /refresh`        | JSON `{ refreshToken }`                                                                        | `200` with a new token pair for the same session. Replace the stored refresh token.                                                              |
| `GET /me`              | Access token                                                                                   | `200` with the current account and email verification state.                                                                                     |
| `GET /sessions`        | Access token                                                                                   | `200` with the caller's active sessions.                                                                                                         |
| `DELETE /sessions/:id` | Access token. Omit the body or send `{}`.                                                      | `204`. Revokes that device, including when it is the current device.                                                                             |
| `POST /logout`         | JSON `{ refreshToken }`. Send the device's current token even if its access token has expired. | `204`. An unexpired predecessor can also end its family. Repeated requests and unknown, expired, or ended credentials receive the same response. |
| `POST /logout-all`     | Access token. Omit the body or send `{}`.                                                      | `204`. Revokes all sessions for that account, including the calling device.                                                                      |

Pass access tokens as `Authorization: Bearer <accessToken>`. Successful login and refresh return `{ accessToken, refreshToken, tokenType, expiresIn }`, where `tokenType` is `Bearer` and `expiresIn` is 900 seconds. Session listings contain `id`, `deviceName`, `createdAt`, `lastActivityAt`, `inactiveExpiresAt`, `absoluteExpiresAt`, and `current`. Dates are ISO 8601 UTC timestamps. The API does not return token digests or rotation records.

## Verification and account recovery

| Method and path             | Credentials and body                                     | Successful response                                                                                                |
| --------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `POST /resend-verification` | JSON `{ email }`                                         | Generic `202`. Eligible pending accounts receive a verification email.                                             |
| `POST /verify-email`        | JSON `{ token, password }`                               | `204`. Requires the account's current password as well as the emailed token. Sign in afterward.                    |
| `POST /forgot-password`     | JSON `{ email }`                                         | Generic `202`, including for unknown or disabled accounts.                                                         |
| `POST /reset-password`      | JSON `{ token, newPassword }`                            | `204`. Replaces the password, consumes outstanding action tokens, revokes every session, and requires fresh login. |
| `POST /change-password`     | Access token and JSON `{ currentPassword, newPassword }` | `204`. Revokes every session, including the current one. Sign in with the new password.                            |
| `DELETE /account`           | Access token and JSON `{ password }`                     | `204`. Permanently deletes the account and its server-owned data.                                                  |

Registration requests verification for new accounts only. New users receive no usable session until verified. Older local sessions for unverified users are also denied. Verification requires the password to prevent an unsolicited link click from activating an account with a password chosen by someone else. A mailbox owner who did not choose the password can reset it, request a fresh verification link, and verify with the new password. Reset itself does not verify an email address.

Action tokens are 32 random bytes. MySQL stores only SHA-256 digests. Verification tokens expire after 24 hours and reset tokens after 30 minutes. Tokens are purpose-specific and single-use. Repeated issuance for the same purpose and account is suppressed for one minute while the previous request has an unused, unexpired token. Email issuance has per-IP and per-email limits. Verification, reset, password change, and deletion also have per-IP limits. Passwords contain 15–128 characters for registration and replacement.

Invalid, expired, consumed, and wrong-purpose tokens receive `400` with `{ "message": "Invalid or expired account action" }`. Incorrect current credentials receive `401`. Password reuse on change receives `400` with `{ "message": "Choose a different password" }`. Database failures receive generic `503` responses. Password writes and revocations are transactional.

### Delivery and cleanup

Delivery is best-effort after database writes. Resend latency and delivery status are excluded from public responses. Each process limits account mail to eight concurrent sends and applies a ten-second request timeout. Delivery failures emit a fixed warning without request details. Account email is disabled when Resend SDK debugging is enabled. A failed or interrupted send leaves a recoverable pending account, and a later resend can issue a fresh link. There is no durable delivery queue. Before production use of email as the sole recovery channel, add a MySQL outbox with bounded retries, stable Resend idempotency keys, and delivery monitoring. Protect any persisted retry payload containing a live token with encryption and a separate key, and remove it after delivery or expiry. Generic responses remove explicit account-existence signals, though database timing and email receipt can still differ. Limits are process-local apart from the database issuance cooldown.

Send tokens only in JSON request bodies. First-party pages should remove the URL fragment after extracting the token and keep it out of telemetry. Periodically delete expired action-token rows in small batches using the expiry index, including expired consumed tokens. Retain unexpired records to preserve single-use state and issuance history. No automatic cleanup is installed.

### KMP account deletion

The server transaction deletes sessions, refresh and action tokens, journeys, and GPS points by foreign-key cascade. Other accounts are unaffected. Server deletion cannot erase data already stored on a device. Before submitting deletion, the KMP app should warn that unsynchronized journeys will be lost and offer any supported export before confirmation. After `204`, clear secure credentials, account-scoped cached journeys and pending uploads, stop synchronization jobs for that account, and return to sign-in. Never upload old queued journeys under a newly registered account. If the response is lost, treat a later unauthorized response as a reason to stop uploads and resolve account state before clearing data.

## Expiration and rotation

- Access tokens expire after 15 minutes. Each carries a stable session ID. Protected requests check account status and the associated session in MySQL. Revocation takes effect on subsequent authorization checks. Requests already authorized may finish.
- A session expires after 30 days without a successful refresh or 90 days after login, whichever comes first. Login initializes last activity. Refresh updates it. Ordinary access-token requests do not extend it.
- The server stores SHA-256 digests of 32-byte random refresh tokens. A successful refresh consumes the old token, inserts its successor, and updates activity in the same transaction. The current token expires at the inactivity deadline, capped by the absolute session deadline.
- Rotated token records are kept through their recorded expiry. Presenting a previously rotated, unexpired token revokes the entire associated session, including its successor and all access tokens for that device. Other devices stay signed in. An expired token is denied after its replay-detection window.
- Two simultaneous refresh requests using the same token are serialized. At most one receives a pair. The other detects reuse and revokes the session, so the winning pair may already be unusable when it reaches the client. Do not replay a token after losing a refresh response. Sign in again to establish a new session. [Refresh-token rotation guidance](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14.2)
- Access tokens issued before Phase 1B.2 lack a session ID. Clients must sign in again after the upgrade.

## Errors

| Status        | Meaning                                                                                                                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`         | Invalid JSON or request fields. Malformed logout credentials return `{ "message": "Invalid refresh token" }`.                                                                                                                            |
| `401`         | Missing or invalid access credentials, invalid login credentials, or an unacceptable refresh token. Refresh uses `{ "message": "Invalid refresh token" }` for malformed token values, unknown or expired tokens, revocation, and replay. |
| `404`         | The deletion target is missing, inactive, or outside the caller's account. The response is `{ "message": "Session not found" }`.                                                                                                         |
| `413` / `415` | Request body exceeds the auth parser limit or uses an unsupported encoding.                                                                                                                                                              |
| `429`         | Rate limit exceeded. Refresh allows 60 requests per IP per 15 minutes. Logout, logout-all, and device revocation share a 30-request IP limit over the same window.                                                                       |
| `503`         | Authentication is temporarily unavailable. Responses omit storage and signing details.                                                                                                                                                   |

## Mobile client storage

- Prefer keeping the short-lived access token in memory. Store the refresh token in device-only Keychain storage on iOS or in app-private storage encrypted with a key backed by Android Keystore. Exclude credentials from backups, analytics, logs, crash reports, URLs, and plaintext preferences. [Apple Keychain](https://developer.apple.com/documentation/security/using-the-keychain-to-manage-user-secrets) · [Android Keystore](https://developer.android.com/privacy-and-security/keystore)
- Allow only one refresh operation per device session at a time. Replace the stored refresh token atomically when a new pair arrives. On a refresh `401` or a lost response with unknown outcome, clear local credentials and request a fresh login.
- After confirmed device logout, clear the local token pair. If the device is offline and discards the credentials, use another signed-in device to revoke its server session.

## Operations and retry policy

Keep strict replay detection. Coalesce concurrent refreshes on each client and do not automatically retry a request whose outcome is unknown. A grace period that accepts a consumed bearer token can let a second holder retrieve its successor. Reliable bounded retries would require a separate design with device-bound proof and a securely recoverable response.

A repeated logout is safe with the same refresh token. After logout-all succeeds, the caller's bearer token is revoked and a repeated call with that token returns `401`. Authorization for device removal and logout-all is checked again under the account lock, so an earlier authorization cannot revoke devices after the caller itself has been revoked.

There is no automatic purge. For a future maintenance job, delete expired refresh-token rows in bounded batches using the expiry index. Keep rotated records through their token expiry unless deleting an already expired session. Prune sessions after their absolute deadline, allowing the foreign key to cascade through their remaining token rows. Avoid logging auth bodies, authorization headers, or credential-bearing query strings at the proxy. Send refresh tokens only in the JSON body.

## Production readiness

| Item                                      | Required by                        | Acceptance criteria                                                                                                                                                                                                                                                                  |
| ----------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MySQL 8.4                                 | Before backend deployment          | Apply all migrations and run the complete integration suite and drift checks on MySQL 8.4. Verify the first password-authenticated connection after restart with pinned RSA on loopback and verified TLS on the intended TLS path. MySQL 9.6 results do not establish compatibility. |
| Reverse proxy                             | Before backend deployment          | Verify actual proxy trust and header replacement, TLS termination, direct-access restrictions, and credential-safe access logging.                                                                                                                                                   |
| Live Resend                               | Before public account registration | Deliver verification, reset, and resend messages through the intended verified sender to controlled recipients. Confirm token-bearing links survive intact with click tracking disabled.                                                                                             |
| Durable email outbox                      | Before public account registration | Provide bounded retry and backoff, stable provider idempotency keys, and failure monitoring. Protect any stored payload containing a live token and remove it after delivery or expiry.                                                                                              |
| Scheduled expired-token cleanup           | Before public account registration | Schedule bounded cleanup for expired action tokens, refresh tokens, and sessions. Retain unexpired records needed for replay detection.                                                                                                                                              |
| Production rate limits                    | Before public account registration | Enforce edge limits and verify shared quota behavior across processes and restarts. Current API request counters are in memory.                                                                                                                                                      |
| Android App Links and iOS Universal Links | During mobile integration          | Verify domain association, deep-link routing, the browser fallback, and password entry for verification.                                                                                                                                                                             |

An isolated backend deployment with registration closed does not validate public account onboarding. The production criteria above are outstanding.

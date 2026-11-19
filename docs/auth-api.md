# Authentication API

All paths below are relative to `/api/v1/auth`. Send JSON bodies with `Content-Type: application/json`. Use HTTPS outside local development. Auth responses are marked `Cache-Control: no-store`.

| Method and path        | Credentials and body                                                                           | Successful response                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /register`       | JSON `{ email, password }`                                                                     | `202` with `{ "message": "Registration request accepted" }`, including for existing emails.                                                      |
| `POST /login`          | JSON `{ email, password, deviceName? }`. The optional device label is at most 100 characters.  | `200` with a token pair. Each successful login creates a separate device session.                                                                |
| `POST /refresh`        | JSON `{ refreshToken }`                                                                        | `200` with a new token pair for the same session. Replace the stored refresh token.                                                              |
| `GET /me`              | Access token                                                                                   | `200` with the current account and email verification state.                                                                                     |
| `GET /sessions`        | Access token                                                                                   | `200` with the caller's active sessions.                                                                                                         |
| `DELETE /sessions/:id` | Access token. Omit the body or send `{}`.                                                      | `204`. Revokes that device, including when it is the current device.                                                                             |
| `POST /logout`         | JSON `{ refreshToken }`. Send the device's current token even if its access token has expired. | `204`. An unexpired predecessor can also end its family. Repeated requests and unknown, expired, or ended credentials receive the same response. |
| `POST /logout-all`     | Access token. Omit the body or send `{}`.                                                      | `204`. Revokes all sessions for that account, including the calling device.                                                                      |

Pass access tokens as `Authorization: Bearer <accessToken>`. Successful login and refresh return `{ accessToken, refreshToken, tokenType, expiresIn }`, where `tokenType` is `Bearer` and `expiresIn` is 900 seconds. Session listings contain `id`, `deviceName`, `createdAt`, `lastActivityAt`, `inactiveExpiresAt`, `absoluteExpiresAt`, and `current`. Dates are ISO 8601 UTC timestamps. The API does not return token digests or rotation records.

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

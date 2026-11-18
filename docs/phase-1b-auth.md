# Phase 1B authentication proposal

Phase 1A still uses `@supabase/supabase-js`. The auth middleware creates the client with `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`, resolves bearer tokens through `supabase.auth.getUser`, and exposes `req.supabaseUser`. Every profile and journey route uses that middleware. The controllers use the Supabase subject to look up or create a local `User` via `authUserId`. Profile responses take the email from the Supabase principal. Health and contact routes are public.

In Phase 1B, replace the middleware with local access-token verification and expose an application principal keyed by `User.id`. Move account creation into registration. Read and update the profile by local user ID and scope journey operations directly to `Journey.userId`. Update clients to use the API’s registration, login, refresh, logout, verification and password-reset endpoints. Supabase-issued sessions will require a new login. Once the client cutover is complete, remove the SDK, environment keys, request augmentation and `User.authUserId`.

## Proposed Prisma models

Replace the existing `User` in Phase 1B and keep the existing `Journey.userId` relation. Use its current storage type so the foreign key continues to match.

```prisma
model User {
  id              String             @id @default(uuid())
  email           String             @unique @db.VarChar(254)
  passwordHash    String             @db.VarChar(255)
  name            String?
  emailVerifiedAt DateTime?
  createdAt       DateTime           @default(now())
  updatedAt       DateTime           @updatedAt
  journeys        Journey[]
  sessions        RefreshSession[]
  actionTokens    AccountActionToken[]
}

model RefreshSession {
  id          String         @id @default(uuid())
  userId      String
  deviceLabel String?        @db.VarChar(120)
  createdAt   DateTime       @default(now())
  lastUsedAt  DateTime       @default(now())
  expiresAt   DateTime
  revokedAt   DateTime?
  user        User           @relation(fields: [userId], references: [id], onDelete: Cascade)
  tokens      RefreshToken[]

  @@index([userId])
  @@index([expiresAt])
}

model RefreshToken {
  id         String         @id @default(uuid())
  sessionId  String
  tokenHash  Bytes          @unique @db.Binary(32)
  createdAt  DateTime       @default(now())
  expiresAt  DateTime
  consumedAt DateTime?
  session    RefreshSession @relation(fields: [sessionId], references: [id], onDelete: Cascade)

  @@index([sessionId])
}

enum AccountActionPurpose {
  VERIFY_EMAIL
  RESET_PASSWORD
}

model AccountActionToken {
  id          String               @id @default(uuid())
  userId      String
  purpose     AccountActionPurpose
  targetEmail String?              @db.VarChar(254)
  tokenHash   Bytes                @unique @db.Binary(32)
  createdAt   DateTime             @default(now())
  expiresAt   DateTime
  consumedAt  DateTime?
  user        User                 @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@index([userId, purpose])
  @@index([expiresAt])
}
```

## Device sessions and refresh rotation

Create a `RefreshSession` per device login. Its ID identifies the token family. A device label is display metadata. Support listing sessions, revoking one session on logout, and revoking all sessions after a password reset. Set an absolute lifetime for the session and a shorter inactivity lifetime for refresh tokens.

Issue high-entropy opaque tokens and store only SHA-256 digests. To refresh, lock the session row in a transaction, then re-read the presented token and session under that lock. Check revocation and expiry. Consume the current token, insert its successor, and update `lastUsedAt` in the same transaction. Return the new credentials only after commit. Serialize refreshes per device in the client to avoid legitimate concurrent attempts.

Keep consumed digests until the token family can no longer be used. If a consumed token is replayed while the family is active, revoke that entire family in the transaction, commit the revocation, then return an authentication error. This policy treats a lost refresh response or duplicate concurrent request as replay and requires that device to sign in again. Other device sessions remain valid.

## Access tokens and key rotation

Issue short-lived signed JWTs with the local user ID as the subject, the session ID as a claim, and a `kid` identifying the signing key. Verify the signature with a configured allowlist of keys and algorithms, then check issuer, audience, expiry, account and session status. Ignore token-supplied key URLs.

Keep signing private keys outside Git. Publish the new verification key to all verifiers before switching issuance to the new key. Retain the previous verification key for the longest outstanding access-token lifetime plus allowed clock skew. If a signing key is compromised, remove it immediately and require affected clients to refresh or sign in again.

## Passwords, email, and account deletion

- Normalize email consistently before lookup and insertion. Enforce uniqueness with an explicit email collation that matches the normalization policy. Store Argon2id hashes in encoded form with salt and parameters. Tune the cost and bound concurrent hashing on the intended host.
- Use random, expiring, single-use action tokens. Store each token's SHA-256 digest and purpose. Bind verification tokens to the target email. Verify the purpose, digest, expiry and unconsumed state in the same transaction that consumes the token and records verification or replaces the password. Invalidate older reset tokens and revoke all sessions in the password-reset transaction. Invalidate verification tokens when the target address changes.
- Rate-limit login, registration, reset and verification requests per source and normalized account identifier. Apply the same policy to unknown accounts. Use generic credential errors, comparable login work for missing accounts, and uniform registration and recovery responses to reduce account enumeration. Keep tokens out of logs. Use shared rate-limit state if multiple API processes serve auth.
- Require recent authentication to delete an account. Hard-delete the user so MySQL cascades through sessions, refresh tokens, action tokens, journeys and journey points.

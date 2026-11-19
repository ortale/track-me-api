# Phase 1B authentication proposal

Phase 1B.1 replaces Supabase middleware with local access-token verification. Registration creates local accounts, profiles use the local account ID, and journeys are scoped to `Journey.userId`. The Supabase SDK and environment settings are gone. The historical `authUserId` column remains as nullable `legacyAuthUserId` to preserve the old identity mapping. A later legacy-account cutover can remove it after resolving ownership.

Phase 1B.2 implements device sessions and refresh rotation. See the [authentication API reference](auth-api.md) for the shipped contract. Phase 1B.3 implements email verification, password recovery and change, and account deletion. The Prisma schema is authoritative for the implemented models. The sketch below records the original design.

## Proposed Prisma models

Replace the existing `User` in Phase 1B and keep the existing `Journey.userId` relation. Use its current storage type so the foreign key continues to match.

```prisma
model User {
  id              String             @id @default(uuid())
  email           String             @unique @db.VarChar(254)
  passwordHash    String             @db.VarChar(255)
  name            String?
  emailVerifiedAt DateTime?
  disabledAt      DateTime?
  createdAt       DateTime           @default(now())
  updatedAt       DateTime           @updatedAt
  journeys        Journey[]
  authSessions    AuthSession[]
  actionTokens    AccountActionToken[]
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

Device sessions use the [implemented rotation and revocation policy](auth-api.md#expiration-and-rotation). A password reset will revoke all sessions in the transaction that replaces the password.

## Access tokens and key rotation

Issue short-lived signed JWTs with the local user ID as the subject, the session ID as a claim, and a `kid` identifying the signing key. Verify the signature with a configured allowlist of keys and algorithms, then check issuer, audience, expiry, account and session status. Ignore token-supplied key URLs.

Keep signing private keys outside Git. Publish the new verification key to all verifiers before switching issuance to the new key. Retain the previous verification key for the longest outstanding access-token lifetime plus allowed clock skew. If a signing key is compromised, remove it immediately and require affected clients to refresh or sign in again.

## Passwords, email, and account deletion

- Normalize email consistently before lookup and insertion. Enforce uniqueness with an explicit email collation that matches the normalization policy. Store Argon2id hashes in encoded form with salt and parameters. Tune the cost and bound concurrent hashing on the intended host.
- Use random, expiring, single-use action tokens. Store each token's SHA-256 digest and purpose. Bind verification tokens to the target email. Verify the purpose, digest, expiry and unconsumed state in the same transaction that consumes the token and records verification or replaces the password. Invalidate older reset tokens and revoke all sessions in the password-reset transaction. Invalidate verification tokens when the target address changes.
- Rate-limit login, registration, reset and verification requests per source and normalized account identifier. Apply the same policy to unknown accounts. Use generic credential errors, comparable login work for missing accounts, and uniform registration and recovery responses to reduce account enumeration. Keep tokens out of logs. Use shared rate-limit state if multiple API processes serve auth.
- Require recent authentication to delete an account. Hard-delete the user so MySQL cascades through sessions, refresh tokens, action tokens, journeys and journey points.

CREATE TABLE ExternalIdentity (
  provider VARCHAR(32) NOT NULL,
  subject VARBINARY(255) NOT NULL,
  userId VARCHAR(191) NOT NULL,
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX ExternalIdentity_userId_provider_key (userId, provider),
  PRIMARY KEY (provider, subject),
  CONSTRAINT ExternalIdentity_userId_fkey FOREIGN KEY (userId) REFERENCES `User`(id) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IdentityChallenge (
  digest BINARY(32) NOT NULL,
  sessionId VARCHAR(191) NULL,
  issuedAt DATETIME(3) NOT NULL,
  expiresAt DATETIME(3) NOT NULL,
  INDEX IdentityChallenge_sessionId_idx (sessionId),
  INDEX IdentityChallenge_expiresAt_idx (expiresAt),
  PRIMARY KEY (digest),
  CONSTRAINT IdentityChallenge_sessionId_fkey FOREIGN KEY (sessionId) REFERENCES AuthSession(id) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

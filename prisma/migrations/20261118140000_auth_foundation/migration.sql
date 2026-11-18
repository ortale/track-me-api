-- Preserve legacy users and journey ownership while leaving legacy accounts ineligible for login.
ALTER TABLE `User`
    MODIFY `authUserId` VARCHAR(191) NULL,
    ADD COLUMN `email` VARCHAR(254) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    ADD COLUMN `passwordHash` VARCHAR(255) NULL,
    ADD COLUMN `emailVerifiedAt` DATETIME(3) NULL,
    ADD COLUMN `disabledAt` DATETIME(3) NULL,
    ADD UNIQUE INDEX `User_email_key` (`email`);

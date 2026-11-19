-- AlterTable
ALTER TABLE `Journey` ADD COLUMN `clientJourneyId` CHAR(36) NULL,
    ADD COLUMN `creationFingerprint` CHAR(64) NULL,
    ADD COLUMN `discardedAt` DATETIME(3) NULL,
    ADD COLUMN `finalGpsSequence` INTEGER NULL,
    ADD COLUMN `lifecycleOccurredAt` DATETIME(3) NULL,
    ADD COLUMN `lifecycleState` ENUM('RECORDING', 'PAUSED', 'FINISHED', 'DISCARDED') NULL,
    ADD COLUMN `lifecycleVersion` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `protocolVersion` INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE `JourneyLifecycleOperation` (
    `journeyId` VARCHAR(191) NOT NULL,
    `operationId` CHAR(36) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `action` VARCHAR(7) NOT NULL,
    `state` ENUM('RECORDING', 'PAUSED', 'FINISHED', 'DISCARDED') NOT NULL,
    `version` INTEGER NOT NULL,
    `occurredAt` DATETIME(3) NOT NULL,
    `appliedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`journeyId`, `operationId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Journey_userId_protocolVersion_startedAt_idx` ON `Journey`(`userId`, `protocolVersion`, `startedAt`);

-- CreateIndex
CREATE UNIQUE INDEX `Journey_clientJourneyId_userId_key` ON `Journey`(`clientJourneyId`, `userId`);

-- AddForeignKey
ALTER TABLE `JourneyLifecycleOperation` ADD CONSTRAINT `JourneyLifecycleOperation_journeyId_fkey` FOREIGN KEY (`journeyId`) REFERENCES `Journey`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

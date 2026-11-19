-- AlterTable
ALTER TABLE `Journey` MODIFY `finalGpsSequence` BIGINT NULL;

-- AlterTable
ALTER TABLE `JourneyLifecycleOperation` ADD COLUMN `finalSequence` BIGINT NULL;

-- AlterTable
ALTER TABLE `JourneyPoint` ADD COLUMN `clientPointId` CHAR(36) NULL,
    ADD COLUMN `sequence` BIGINT NULL;

-- CreateTable
CREATE TABLE `JourneyPointBatch` (
    `journeyId` VARCHAR(191) NOT NULL,
    `batchId` CHAR(36) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `inserted` INTEGER NOT NULL,
    `alreadyPresent` INTEGER NOT NULL,

    PRIMARY KEY (`journeyId`, `batchId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `JourneyPoint_journeyId_sequence_idx` ON `JourneyPoint`(`journeyId`, `sequence`);

-- CreateIndex
CREATE UNIQUE INDEX `JourneyPoint_clientPointId_journeyId_key` ON `JourneyPoint`(`clientPointId`, `journeyId`);

-- CreateIndex
CREATE UNIQUE INDEX `JourneyPoint_sequence_journeyId_key` ON `JourneyPoint`(`sequence`, `journeyId`);

-- AddForeignKey
ALTER TABLE `JourneyPointBatch` ADD CONSTRAINT `JourneyPointBatch_journeyId_fkey` FOREIGN KEY (`journeyId`) REFERENCES `Journey`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Keep legacy points nullable while bounding v2 sequences to JSON safe integers.
ALTER TABLE `JourneyPoint` ADD CONSTRAINT `JourneyPoint_sequence_range`
    CHECK (`sequence` BETWEEN 1 AND 9007199254740991);

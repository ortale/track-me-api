import { Prisma, type PrismaClient } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import {
	nextJourneyState,
	type JourneyLifecycleRepository,
} from "./lifecycle.js";

import { lockJourney } from "./lock-journey.js";

const journeySelection = {
	clientJourneyId: true,
	lifecycleState: true,
	lifecycleVersion: true,
	name: true,
	startedAt: true,
	finishedAt: true,
	finalGpsSequence: true,
	discardedAt: true,
	creationFingerprint: true,
} satisfies Prisma.JourneySelect;
const receiptSelection = {
	operationId: true,
	action: true,
	state: true,
	version: true,
	occurredAt: true,
	appliedAt: true,
	finalSequence: true,
} satisfies Prisma.JourneyLifecycleOperationSelect;

function publicReceipt<T extends { finalSequence: bigint | null }>({
	finalSequence,
	...receipt
}: T) {
	return finalSequence === null
		? receipt
		: { ...receipt, finalSequence: Number(finalSequence) };
}

function resource(
	id: string,
	row: Prisma.JourneyGetPayload<{ select: typeof journeySelection }>,
) {
	if (!row.lifecycleState) throw new Error("Missing v2 journey state");
	const discarded = row.lifecycleState === "DISCARDED";
	return {
		clientJourneyId: id,
		state: row.lifecycleState,
		version: row.lifecycleVersion,
		name: discarded ? null : row.name,
		startedAt: discarded ? null : row.startedAt,
		finishedAt: row.finishedAt,
		...(row.finalGpsSequence === null
			? {}
			: { finalSequence: Number(row.finalGpsSequence) }),
		discardedAt: row.discardedAt,
	};
}

export function createPrismaJourneyLifecycle(
	db: PrismaClient,
): JourneyLifecycleRepository {
	return {
		async create(userId, clientJourneyId, input, fingerprint) {
			try {
				const row = await db.journey.create({
					data: {
						...input,
						clientJourneyId,
						userId,
						protocolVersion: 2,
						lifecycleState: "RECORDING",
						lifecycleOccurredAt: input.startedAt,
						creationFingerprint: fingerprint,
					},
					select: journeySelection,
				});
				return {
					created: true,
					journey: resource(clientJourneyId, row),
				};
			} catch (error) {
				if (!(
					error instanceof Prisma.PrismaClientKnownRequestError &&
					error.code === "P2002"
				))
					throw error;
				const row = await db.journey.findUnique({
					where: {
						clientJourneyId_userId: { clientJourneyId, userId },
						protocolVersion: 2,
					},
					select: journeySelection,
				});
				if (!row) throw error;
				if (row.creationFingerprint !== fingerprint)
					return { conflict: "CREATION_CONFLICT" };
				return {
					created: false,
					journey: resource(clientJourneyId, row),
				};
			}
		},
		transition(userId, clientJourneyId, input, fingerprint) {
			return db.$transaction(
				async (tx) => {
					const row = await lockJourney(tx, userId, clientJourneyId);
					if (!row) return null;
					const existing =
						await tx.journeyLifecycleOperation.findUnique({
							where: {
								journeyId_operationId: {
									journeyId: row.id,
									operationId: input.operationId,
								},
							},
							select: { ...receiptSelection, fingerprint: true },
						});
					if (existing) {
						const { fingerprint: storedFingerprint, ...receipt } =
							existing;
						return storedFingerprint === fingerprint
							? { receipt: publicReceipt(receipt) }
							: { conflict: "OPERATION_CONFLICT" };
					}
					if (row.lifecycleVersion !== input.expectedVersion)
						return { conflict: "STALE_VERSION" };
					if (input.occurredAt < row.lifecycleOccurredAt)
						return { conflict: "INVALID_CHRONOLOGY" };
					const state = nextJourneyState(
						row.lifecycleState,
						input.action,
					);
					if (state === "INVALID_TRANSITION")
						return { conflict: state };
					const finalSequence =
						input.action === "finish"
							? BigInt(input.finalSequence)
							: null;
					if (finalSequence !== null) {
						const [stats] = await tx.$queryRaw<
							{
								sequencesPresent: bigint;
								highestSequence: bigint | null;
								unsequencedPoints: bigint;
							}[]
						>`
							SELECT COUNT(sequence) AS sequencesPresent, MAX(sequence) AS highestSequence,
								COUNT(*) - COUNT(CASE WHEN clientPointId IS NOT NULL THEN sequence END) AS unsequencedPoints
							FROM JourneyPoint WHERE journeyId = ${row.id}
						`;
						if (!stats)
							throw new Error("Missing journey point aggregate");
						if (
							stats.unsequencedPoints !== 0n ||
							stats.sequencesPresent !== finalSequence ||
							(stats.highestSequence ?? 0n) !== finalSequence
						) {
							return {
								conflict: "POINTS_INCOMPLETE",
								finalSequence: Number(finalSequence),
								sequencesPresent: Number(
									stats.sequencesPresent,
								),
								highestSequence:
									stats.highestSequence === null
										? null
										: Number(stats.highestSequence),
								unsequencedPoints: Number(
									stats.unsequencedPoints,
								),
							};
						}
					}
					const version = row.lifecycleVersion + 1;
					if (state === "DISCARDED")
						await tx.journeyPoint.deleteMany({
							where: { journeyId: row.id },
						});
					await tx.journey.update({
						where: { id: row.id },
						data: {
							lifecycleState: state,
							lifecycleVersion: version,
							lifecycleOccurredAt: input.occurredAt,
							...(finalSequence === null
								? {}
								: {
										finishedAt: input.occurredAt,
										finalGpsSequence: finalSequence,
									}),
							...(state === "DISCARDED"
								? {
										name: "",
										startedAt: input.occurredAt,
										discardedAt: input.occurredAt,
										distanceKm: 0,
										finishedAt: null,
										finalGpsSequence: null,
									}
								: {}),
						},
						select: { id: true },
					});
					const receipt = await tx.journeyLifecycleOperation.create({
						data: {
							journeyId: row.id,
							operationId: input.operationId,
							action: input.action,
							state,
							version,
							occurredAt: input.occurredAt,
							fingerprint,
							finalSequence,
						},
						select: receiptSelection,
					});
					return { receipt: publicReceipt(receipt) };
				},
				{ isolationLevel: "ReadCommitted" },
			);
		},
	};
}

export const prismaJourneyLifecycle = createPrismaJourneyLifecycle(prisma);

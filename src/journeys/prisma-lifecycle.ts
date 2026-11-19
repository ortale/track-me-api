import { Prisma, type PrismaClient } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import {
	nextJourneyState,
	type JourneyLifecycleRepository,
} from "./lifecycle.js";

const journeySelection = {
	clientJourneyId: true,
	lifecycleState: true,
	lifecycleVersion: true,
	name: true,
	startedAt: true,
	finishedAt: true,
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
} satisfies Prisma.JourneyLifecycleOperationSelect;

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
					const [row] = await tx.$queryRaw<
						{
							id: string;
							lifecycleState:
								| "RECORDING"
								| "PAUSED"
								| "DISCARDED"
								| "FINISHED";
							lifecycleVersion: number;
							lifecycleOccurredAt: Date;
						}[]
					>`
					SELECT id, lifecycleState, lifecycleVersion, lifecycleOccurredAt
					FROM Journey
					WHERE userId = ${userId} AND clientJourneyId = ${clientJourneyId} AND protocolVersion = 2
					FOR UPDATE
				`;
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
							? { receipt }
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
					if (
						state !== "PAUSED" &&
						state !== "RECORDING" &&
						state !== "DISCARDED"
					)
						return { conflict: state };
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
						},
						select: receiptSelection,
					});
					return { receipt };
				},
				{ isolationLevel: "ReadCommitted" },
			);
		},
	};
}

export const prismaJourneyLifecycle = createPrismaJourneyLifecycle(prisma);

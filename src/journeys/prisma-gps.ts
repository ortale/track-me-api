import { Prisma, type PrismaClient } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { samePoint, type GpsPoint } from "./gps.js";
import { lockJourney } from "./lock-journey.js";

const pointSelection = {
	clientPointId: true,
	sequence: true,
	latitude: true,
	longitude: true,
	recordedAt: true,
} satisfies Prisma.JourneyPointSelect;

type StoredPoint = Prisma.JourneyPointGetPayload<{
	select: typeof pointSelection;
}>;

function publicPoint(point: StoredPoint): GpsPoint {
	if (point.sequence === null || point.clientPointId === null) {
		throw new Error("Point is missing its v2 identity");
	}
	return {
		...point,
		clientPointId: point.clientPointId,
		sequence: Number(point.sequence),
	};
}

export function createPrismaGps(db: PrismaClient) {
	return {
		upload(
			ownerId: string,
			clientJourneyId: string,
			batchId: string,
			points: GpsPoint[],
			fingerprint: string,
		) {
			return db.$transaction(
				async (tx) => {
					const journey = await lockJourney(
						tx,
						ownerId,
						clientJourneyId,
					);
					if (!journey) return null;
					const journeyId = journey.id;
					const existing = await tx.journeyPointBatch.findUnique({
						where: { journeyId_batchId: { journeyId, batchId } },
						select: {
							fingerprint: true,
							batchId: true,
							inserted: true,
							alreadyPresent: true,
						},
					});
					if (existing) {
						const { fingerprint: storedFingerprint, ...receipt } =
							existing;
						return storedFingerprint === fingerprint
							? { receipt }
							: { conflict: "BATCH_CONFLICT" as const };
					}
					if (
						journey.lifecycleState !== "RECORDING" &&
						journey.lifecycleState !== "PAUSED"
					) {
						return { conflict: "JOURNEY_TERMINAL" as const };
					}

					const stored = await tx.journeyPoint.findMany({
						where: {
							journeyId,
							OR: [
								{
									clientPointId: {
										in: points.map(
											(point) => point.clientPointId,
										),
									},
								},
								{
									sequence: {
										in: points.map((point) =>
											BigInt(point.sequence),
										),
									},
								},
							],
						},
						select: pointSelection,
					});
					const byId = new Map(
						stored.map((point) => [point.clientPointId, point]),
					);
					const bySequence = new Map(
						stored.map((point) => [point.sequence, point]),
					);
					const additions = [];
					for (const point of points) {
						const sequence = BigInt(point.sequence);
						const match =
							byId.get(point.clientPointId) ??
							bySequence.get(sequence);
						if (!match) {
							additions.push({ ...point, journeyId, sequence });
						} else if (
							match.sequence === null ||
							match.clientPointId === null ||
							!samePoint(publicPoint(match), point)
						) {
							return { conflict: "POINT_CONFLICT" as const };
						}
					}
					if (additions.length)
						await tx.journeyPoint.createMany({ data: additions });
					const receipt = await tx.journeyPointBatch.create({
						data: {
							journeyId,
							batchId,
							fingerprint,
							inserted: additions.length,
							alreadyPresent: points.length - additions.length,
						},
						select: {
							batchId: true,
							inserted: true,
							alreadyPresent: true,
						},
					});
					return { receipt };
				},
				{ isolationLevel: "ReadCommitted" },
			);
		},
		list(
			ownerId: string,
			clientJourneyId: string,
			after: number,
			limit: number,
		) {
			return db.$transaction(
				async (tx) => {
					const journey = await lockJourney(
						tx,
						ownerId,
						clientJourneyId,
					);
					if (!journey) return null;
					const page = await tx.journeyPoint.findMany({
						where: {
							journeyId: journey.id,
							sequence: { gt: BigInt(after) },
							clientPointId: { not: null },
						},
						orderBy: { sequence: "asc" },
						take: limit + 1,
						select: pointSelection,
					});
					const points = page.slice(0, limit).map(publicPoint);
					return {
						points,
						nextCursor:
							page.length > limit
								? points.at(-1)!.sequence
								: null,
					};
				},
				{ isolationLevel: "ReadCommitted" },
			);
		},
	};
}

export const prismaGps = createPrismaGps(prisma);

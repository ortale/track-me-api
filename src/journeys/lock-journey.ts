import { Prisma } from "../generated/prisma/client.js";
import type { JourneyState } from "./lifecycle.js";

export async function lockJourney(
	tx: Prisma.TransactionClient,
	userId: string,
	clientJourneyId: string,
) {
	const [journey] = await tx.$queryRaw<
		{
			id: string;
			lifecycleState: JourneyState;
			lifecycleVersion: number;
			lifecycleOccurredAt: Date;
		}[]
	>`
		SELECT id, lifecycleState, lifecycleVersion, lifecycleOccurredAt
		FROM Journey
		WHERE userId = ${userId} AND clientJourneyId = ${clientJourneyId} AND protocolVersion = 2
		FOR UPDATE
	`;
	return journey;
}

export function isJourneyContention(error: unknown) {
	if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
	if (["P2024", "P2028", "P2034"].includes(error.code)) return true;
	if (error.code !== "P2010") return false;
	const cause = (
		error.meta?.driverAdapterError as
			{ cause?: { kind: string; code?: number } } | undefined
	)?.cause;
	return (
		cause?.kind === "TransactionWriteConflict" ||
		(cause?.kind === "mysql" && cause.code === 1205)
	);
}

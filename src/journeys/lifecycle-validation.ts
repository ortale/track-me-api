import { z } from "zod";

const maxFutureSkewMs = 5 * 60_000;

export const canonicalUuid = z
	.uuid()
	.refine(
		(value) => value === value.toLowerCase(),
		"Expected a lowercase UUID",
	);
export const timestamp = z.iso
	.datetime({ offset: true })
	.transform((value) => new Date(value))
	.refine((value) => {
		const year = value.getUTCFullYear();
		return year >= 1000 && year <= 9999;
	}, "Expected a timestamp within the MySQL datetime range")
	.refine(
		(value) => value.getTime() <= Date.now() + maxFutureSkewMs,
		"Timestamp is more than five minutes ahead of the server clock",
	);

export const createJourneyInput = z.strictObject({
	name: z.string().trim().min(1).max(200),
	startedAt: timestamp,
});
const transitionFields = {
	operationId: canonicalUuid,
	expectedVersion: z.int().min(0).max(2_147_483_646),
	occurredAt: timestamp,
};

export const transitionJourneyInput = z.discriminatedUnion("action", [
	z.strictObject({
		...transitionFields,
		action: z.enum(["pause", "resume", "discard"]),
	}),
	z.strictObject({
		...transitionFields,
		action: z.literal("finish"),
		finalSequence: z.int().min(0),
	}),
]);

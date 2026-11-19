import { z } from "zod";
import { fingerprint } from "./lifecycle.js";
import { canonicalUuid, timestamp } from "./lifecycle-validation.js";

const point = z.strictObject({
	clientPointId: canonicalUuid,
	sequence: z.int().positive(),
	latitude: z.number().min(-90).max(90),
	longitude: z.number().min(-180).max(180),
	recordedAt: timestamp,
});

export const maxBatchPoints = 250;

export const batchInput = z.strictObject({
	points: z.array(point).min(1).max(maxBatchPoints),
});

const decimal = z
	.string()
	.regex(/^(0|[1-9][0-9]{0,15})$/)
	.transform(Number);
export const pointPageInput = z.strictObject({
	after: decimal.pipe(z.int().min(0)).optional().default(0),
	limit: decimal.pipe(z.int().min(1).max(250)).optional().default(100),
});

export type GpsPoint = z.infer<typeof point>;

function fields(point: GpsPoint) {
	return [
		point.clientPointId,
		point.sequence,
		point.latitude,
		point.longitude,
		point.recordedAt.toISOString(),
	] as const;
}

export function samePoint(a: GpsPoint, b: GpsPoint) {
	return (
		a.clientPointId === b.clientPointId &&
		a.sequence === b.sequence &&
		a.latitude === b.latitude &&
		a.longitude === b.longitude &&
		a.recordedAt.getTime() === b.recordedAt.getTime()
	);
}

export function normalizeBatch(points: readonly GpsPoint[]) {
	const byId = new Map<string, GpsPoint>();
	const bySequence = new Map<number, GpsPoint>();
	for (const point of points) {
		const previous =
			byId.get(point.clientPointId) ?? bySequence.get(point.sequence);
		if (previous && !samePoint(previous, point)) return null;
		byId.set(point.clientPointId, point);
		bySequence.set(point.sequence, point);
	}
	const normalized = [...bySequence.values()].sort(
		(a, b) => a.sequence - b.sequence,
	);
	return {
		points: normalized,
		fingerprint: fingerprint(normalized.flatMap(fields)),
	};
}

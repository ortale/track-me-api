import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
	batchInput,
	normalizeBatch,
	pointPageInput,
} from "../src/journeys/gps.js";
import { nextJourneyState } from "../src/journeys/lifecycle.js";
import {
	canonicalUuid,
	createJourneyInput,
	transitionJourneyInput,
} from "../src/journeys/lifecycle-validation.js";

test("journey transitions reject terminal states and allow validated finish", () => {
	assert.equal(nextJourneyState("RECORDING", "pause"), "PAUSED");
	assert.equal(nextJourneyState("PAUSED", "resume"), "RECORDING");
	for (const state of ["RECORDING", "PAUSED"] as const) {
		assert.equal(nextJourneyState(state, "finish"), "FINISHED");
		assert.equal(nextJourneyState(state, "discard"), "DISCARDED");
	}
	for (const state of ["FINISHED", "DISCARDED"] as const) {
		for (const action of [
			"pause",
			"resume",
			"finish",
			"discard",
		] as const) {
			assert.equal(nextJourneyState(state, action), "INVALID_TRANSITION");
		}
	}
});

test("v2 inputs require lowercase UUIDs and explicitly zoned timestamps", () => {
	assert.equal(
		canonicalUuid.safeParse("A0000000-0000-4000-8000-000000000001").success,
		false,
	);
	for (const startedAt of [
		"2026-11-19",
		"2026-11-19T12:30:00",
		null,
		"1000-01-01T00:00:00+01:00",
	]) {
		assert.equal(
			createJourneyInput.safeParse({ name: "Trip", startedAt }).success,
			false,
		);
	}
	const parsed = createJourneyInput.parse({
		name: " Trip ",
		startedAt: "2026-11-19T12:30:00.1234+01:00",
	});
	assert.equal(parsed.name, "Trip");
	const startedAt = new Date(Date.now() + 60_000).toISOString();
	assert.equal(
		createJourneyInput.safeParse({ name: "Trip", startedAt }).success,
		true,
	);
	assert.equal(parsed.startedAt.toISOString(), "2026-11-19T11:30:00.123Z");
	assert.equal(
		transitionJourneyInput.safeParse({
			operationId: randomUUID(),
			action: "finish",
			expectedVersion: 0,
			occurredAt: "2026-11-19T12:30:00Z",
			finalGpsSequence: 0,
		}).success,
		false,
	);
});

test("GPS batch normalization treats point order, exact repeats and time offsets as equivalent", () => {
	const point = {
		clientPointId: randomUUID(),
		sequence: 1,
		latitude: 90,
		longitude: -180,
		recordedAt: "2020-11-19T01:30:00.1234+01:00",
	};
	const second = { ...point, clientPointId: randomUUID(), sequence: 2 };
	const parse = (...points: unknown[]) => batchInput.parse({ points }).points;
	const first = normalizeBatch(parse(point, second));
	const equivalent = normalizeBatch(
		parse(second, point, {
			...point,
			recordedAt: "2020-11-19T00:30:00.123Z",
		}),
	);
	assert.deepEqual(first, equivalent);
	assert.equal(
		normalizeBatch(parse(point, { ...point, longitude: 0 })),
		null,
	);
	assert.equal(
		normalizeBatch(parse(point, { ...point, clientPointId: randomUUID() })),
		null,
	);
	for (const invalid of [
		{ ...point, sequence: 0 },
		{ ...point, sequence: -1 },
		{ ...point, sequence: 1.5 },
		{ ...point, sequence: Number.MAX_SAFE_INTEGER + 1 },
		{ ...point, latitude: Number.NaN },
		{ ...point, longitude: Infinity },
		{ ...point, latitude: 90.001 },
		{ ...point, longitude: -180.001 },
		{ ...point, recordedAt: "2020-11-19T00:30:00" },
	]) {
		assert.equal(
			batchInput.safeParse({ points: [invalid] }).success,
			false,
		);
	}
	assert.deepEqual(
		pointPageInput.parse({ after: String(Number.MAX_SAFE_INTEGER) }),
		{
			after: Number.MAX_SAFE_INTEGER,
			limit: 100,
		},
	);
	assert.equal(
		pointPageInput.safeParse({ after: ["1", "2"] }).success,
		false,
	);
});

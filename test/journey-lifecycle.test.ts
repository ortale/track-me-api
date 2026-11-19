import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { nextJourneyState } from "../src/journeys/lifecycle.js";
import {
	canonicalUuid,
	createJourneyInput,
	transitionJourneyInput,
} from "../src/journeys/lifecycle-validation.js";

test("journey transitions reject terminal states and defer finish", () => {
	assert.equal(nextJourneyState("RECORDING", "pause"), "PAUSED");
	assert.equal(nextJourneyState("PAUSED", "resume"), "RECORDING");
	for (const state of ["RECORDING", "PAUSED"] as const) {
		assert.equal(nextJourneyState(state, "finish"), "FINISH_UNAVAILABLE");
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

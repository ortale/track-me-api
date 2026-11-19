import { createHash } from "node:crypto";

export type JourneyState = "RECORDING" | "PAUSED" | "FINISHED" | "DISCARDED";
export type JourneyAction = "pause" | "resume" | "finish" | "discard";
export type JourneyConflict =
	| "CREATION_CONFLICT"
	| "OPERATION_CONFLICT"
	| "STALE_VERSION"
	| "INVALID_TRANSITION"
	| "INVALID_CHRONOLOGY"
	| "POINTS_INCOMPLETE";

export interface JourneyCreation {
	name: string;
	startedAt: Date;
}
export type JourneyTransition = {
	operationId: string;
	expectedVersion: number;
	occurredAt: Date;
} & (
	| { action: Exclude<JourneyAction, "finish"> }
	| { action: "finish"; finalSequence: number }
);
export interface JourneyResource {
	clientJourneyId: string;
	state: JourneyState;
	version: number;
	name: string | null;
	startedAt: Date | null;
	finishedAt: Date | null;
	finalSequence?: number;
	discardedAt: Date | null;
}
export interface TransitionReceipt {
	operationId: string;
	action: string;
	state: JourneyState;
	version: number;
	occurredAt: Date;
	appliedAt: Date;
	finalSequence?: number;
}
type Conflict =
	| { conflict: Exclude<JourneyConflict, "POINTS_INCOMPLETE"> }
	| {
			conflict: "POINTS_INCOMPLETE";
			finalSequence: number;
			sequencesPresent: number;
			highestSequence: number | null;
			unsequencedPoints: number;
	  };

export interface JourneyLifecycleRepository {
	create(
		userId: string,
		clientJourneyId: string,
		input: JourneyCreation,
		fingerprint: string,
	): Promise<{ created: boolean; journey: JourneyResource } | Conflict>;
	transition(
		userId: string,
		clientJourneyId: string,
		input: JourneyTransition,
		fingerprint: string,
	): Promise<{ receipt: TransitionReceipt } | Conflict | null>;
}

export function nextJourneyState(
	state: JourneyState,
	action: JourneyAction,
): JourneyState | "INVALID_TRANSITION" {
	if (state === "DISCARDED" || state === "FINISHED")
		return "INVALID_TRANSITION";
	if (action === "finish") return "FINISHED";
	if (action === "discard") return "DISCARDED";
	if (action === "pause" && state === "RECORDING") return "PAUSED";
	if (action === "resume" && state === "PAUSED") return "RECORDING";
	return "INVALID_TRANSITION";
}

export function fingerprint(fields: readonly (string | number)[]) {
	return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function createJourneyLifecycle(repository: JourneyLifecycleRepository) {
	return {
		create(userId: string, id: string, input: JourneyCreation) {
			return repository.create(
				userId,
				id,
				input,
				fingerprint([input.name, input.startedAt.toISOString()]),
			);
		},
		transition(userId: string, id: string, input: JourneyTransition) {
			return repository.transition(
				userId,
				id,
				input,
				fingerprint([
					input.action,
					input.expectedVersion,
					input.occurredAt.toISOString(),
					...(input.action === "finish" ? [input.finalSequence] : []),
				]),
			);
		},
	};
}

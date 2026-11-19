# Journey lifecycle API

Phase 2A adds two authenticated endpoints under `/api/v2/journeys`. Both use the existing bearer-token middleware. Journey and operation identifiers are canonical lowercase UUIDs. Timestamps must include `Z` or a numeric UTC offset and are normalized to UTC milliseconds. The server rejects timestamps more than five minutes ahead of its clock with `400`. Older timestamps remain valid for offline recording, subject to journey chronology.

| Method and path                      | JSON body                                              | Success                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `PUT /:clientJourneyId`              | `{ name, startedAt }`                                  | `201` creates a recording at version 0. `200` returns the current resource for an identical retry.                       |
| `POST /:clientJourneyId/transitions` | `{ operationId, action, expectedVersion, occurredAt }` | `200` returns an immutable operation receipt. Identical retries return the same receipt, including after state advances. |

Creation returns `clientJourneyId`, `state`, `version`, `name`, `startedAt`, `finishedAt`, and `discardedAt`. A discarded resource has null `name` and `startedAt`. Transition receipts contain `operationId`, `action`, `state`, `version`, `occurredAt`, and server-generated `appliedAt`. The server compares normalized creation data and transition data using immutable fingerprints. Reusing an identifier with changed data produces a conflict.

Invalid requests receive `400` with `{ "message": "Invalid journey request" }`. A missing or foreign journey returns the same `404`. Conflicts return `409` with a `code`.

| Code                 | Meaning                                                                                |
| -------------------- | -------------------------------------------------------------------------------------- |
| `CREATION_CONFLICT`  | The owner already used this journey ID with different creation data.                   |
| `OPERATION_CONFLICT` | This journey already used the operation ID with a different command.                   |
| `STALE_VERSION`      | The expected lifecycle version differs from the current version.                       |
| `INVALID_CHRONOLOGY` | The action predates the start or last accepted action. Equal timestamps are permitted. |
| `INVALID_TRANSITION` | The action is invalid in the current state, including a terminal state.                |
| `FINISH_UNAVAILABLE` | Finishing awaits GPS synchronization and completeness validation.                      |

## State and retries

A recording can pause, and a paused journey can resume. Either can be discarded. `FINISHED` and `DISCARDED` are terminal. Phase 2A defers all finish requests, including journeys with no server points, because the server cannot verify whether the device has pending samples. There is no v2 point upload or v2 listing endpoint in this phase.

The owner and client journey ID uniquely identify a v2 journey. Concurrent identical creates converge on one row. A transition locks the owned journey row, resolves an existing receipt before checking version or state, and commits changes and the receipt in one transaction. The controller returns results only after the transaction completes.

Persist journey creation, client IDs, operation IDs, and timestamps before sending them. Recording can begin offline. Retry an uncertain response using the same identifier and normalized payload. On a stale version, reconcile against the current resource returned by an identical creation retry before choosing a new action. Store synchronization progress separately from lifecycle state.

## Discard and retention

Discard deletes any stored points in the same transaction as the terminal state and receipt. It also clears the stored name and replaces the original start time with the discard time. The public tombstone exposes no original name, start time, or points. Server IDs, owner, creation fingerprint, lifecycle timestamps, and minimal receipts remain so old requests cannot resurrect the journey. Retain tombstones and receipts for the lifetime of the account until an agreed offline replay cutoff exists. Account deletion cascades through tombstones and receipts. Future point writers must take the same parent lock and reject new writes to terminal journeys.

## Legacy compatibility and rollout

V1 lists and operates on legacy journeys only. Its existing request and response shapes remain intact. A v2 server ID receives `404` on v1 detail, updates, deletion, and point routes. Existing records retain their original server IDs, points, and timestamps, with protocol version 1 by default. No historical lifecycle state is inferred. The migration adds owner-scoped uniqueness and an operation table that cascades on journey deletion.

Apply the additive migration before starting this application version. A binary that predates the v1 isolation rules must not serve writes after v2 traffic starts. MySQL 8.4 remains a required compatibility check before merging or deployment.

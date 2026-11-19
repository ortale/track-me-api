# Journey lifecycle API

The authenticated journey endpoints live under `/api/v2/journeys`. Both use the existing bearer-token middleware. Journey and operation identifiers are canonical lowercase UUIDs. Timestamps must include `Z` or a numeric UTC offset and are normalized to UTC milliseconds. The server rejects timestamps more than five minutes ahead of its clock with `400`. Older timestamps remain valid for offline recording, subject to journey chronology.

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
| `POINTS_INCOMPLETE`  | The stored points do not match the requested final sequence.                           |

## State and retries

A recording can pause, and a paused journey can resume. Either can be discarded or finished. `FINISHED` and `DISCARDED` are terminal. The finish request adds a required `finalSequence` to the transition body. It is a non-negative JSON safe integer. On success the journey and the receipt expose `finalSequence`, and the journey's `finishedAt` is set to the normalized `occurredAt`. The expected version increments once.

The owner and client journey ID uniquely identify a v2 journey. Concurrent identical creates converge on one row. A transition locks the owned journey row, resolves an existing receipt before checking version or state, and commits changes and the receipt in one transaction. The controller returns results only after the transaction completes.

Persist journey creation, client IDs, operation IDs, and timestamps before sending them. Recording can begin offline. Retry an uncertain response using the same identifier and normalized payload. On a stale version, reconcile against the current resource returned by an identical creation retry before choosing a new action. Store synchronization progress separately from lifecycle state.

## GPS batch upload

Send `PUT /api/v2/journeys/:clientJourneyId/point-batches/:batchId` with a canonical lowercase UUID batch ID and a JSON body of the form:

```json
{
  "points": [
    {
      "clientPointId": "00000000-0000-4000-8000-000000000001",
      "sequence": 1,
      "latitude": 51.5,
      "longitude": -0.1,
      "recordedAt": "2026-11-19T12:00:00.000Z"
    }
  ]
}
```

Assign stable UUIDs and positive, unique safe-integer sequences within each journey, starting at 1. The server accepts batches in any order while recording or paused. It treats coordinates, normalized UTC millisecond timestamp, point ID, and sequence as immutable. Exact duplicates within one batch count once, and a point already stored by another batch is a no-op. Arrival order and JSON field order have no effect on the normalized fingerprint.

Successful requests return `200` with `{ "batchId": "...", "inserted": 1, "alreadyPresent": 0 }`. Counts describe the original commit, including on retry after later uploads, finish, or discard. The server checks stored receipts before terminal state. New batches against a terminal journey return `409 JOURNEY_TERMINAL`. A reused batch ID with different normalized content returns `409 BATCH_CONFLICT`. A point ID or sequence reused with different data returns `409 POINT_CONFLICT` and inserts nothing. Missing and foreign journeys return the same `404`.

The endpoint accepts 1–250 entries and a body up to 256 KiB. Invalid bodies return `400 INVALID_POINT_BATCH`; oversized payloads return `413 BATCH_BODY_TOO_LARGE`. These initial limits are subject to performance validation on MySQL 8.4. The v1 JSON limit remains 1 MiB. Transient database contention can return `503 JOURNEY_BUSY` with `Retry-After: 1`. Wait at least that long before retrying a mutation with the same ID and payload.

## Point pagination

Use `GET /api/v2/journeys/:clientJourneyId/points?after=0&limit=100`. The defaults are `after=0` and `limit=100`, with a maximum limit of 250. Results contain only v2 point objects in ascending sequence, in `{ "points": [...], "nextCursor": 123 }`. When there is no further page at the time of the read, `nextCursor` is null. On an active journey this does not indicate that synchronization is complete. To continue, send that cursor as the exclusive `after` sequence. Invalid parameters return `400 INVALID_POINT_PAGE`.

Pages are consistent per request. While a journey is active, late batches can populate gaps behind a cursor. Start a fresh scan from zero to discover them, or paginate after finish to read a stable set. A discarded journey returns an empty page.

## Atomic completion

Upload and finish take the same exclusive parent-row lock, as does discard. Each successful upload commits points and the batch receipt together. Finish under that lock aggregates the number of sequenced rows, the maximum sequence, and the count lacking a sequence or client point ID. The range index starts with the journey ID. The unique constraint and positive sequence range mean a count of `finalSequence` with that same maximum proves every sequence from 1 through `finalSequence` exists. Zero requires an empty journey. The database scans stored rows and keeps constant-size aggregate state even if the requested sequence is large.

An incomplete request returns `409` with `code: "POINTS_INCOMPLETE"`, `finalSequence`, `sequencesPresent`, `highestSequence` (null when absent), and `unsequencedPoints`. It writes neither state nor a success receipt. Once missing batches arrive, retry the same finish command. If the version has since changed, reconcile first and choose a new operation ID for the revised command. A confirmed completion rejects new batches, while a lost response can be recovered by replaying the original command. Local upload progress and retry queues remain separate from server lifecycle state.

## Discard and retention

Discard deletes any stored points in the same transaction as the terminal state and receipt. It also clears the stored name and replaces the original start time with the discard time. The public tombstone exposes no original name, start time, or points. Server IDs, owner, creation fingerprint, lifecycle timestamps, and minimal operation and batch receipts remain so old requests cannot resurrect the journey. Retain tombstones and receipts for the lifetime of the account until an agreed offline replay cutoff exists. Account deletion cascades through tombstones and receipts. Replaying a committed batch after discard returns historical counts and writes no points. Account deletion removes the journey, points, and receipts together. Point uploads take the same parent lock and reject new writes to terminal journeys.

## Legacy compatibility and rollout

V1 lists and operates on legacy journeys only. Its existing request and response shapes remain intact. A v2 server ID receives `404` on v1 detail, updates, deletion, and point routes. Existing records retain their original server IDs, points, and timestamps, with protocol version 1 by default. No historical lifecycle state is inferred. The additive migrations keep legacy point IDs and leave their client IDs and sequences null. V2 uniqueness applies per journey and receipts cascade on journey deletion.

Apply the additive migration before starting this application version. A binary that predates the v1 isolation rules must not serve writes after v2 traffic starts. MySQL 8.4 remains a required compatibility check before merging or deployment.

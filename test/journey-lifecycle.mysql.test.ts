import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";

test("journey v2 lifecycle is idempotent and isolated from legacy writers", async (t) => {
	const testUrl = process.env.MYSQL_TEST_DATABASE_URL;
	assert.ok(testUrl, "Provide MYSQL_TEST_DATABASE_URL");
	const url = new URL(testUrl);
	assert.ok(
		url.protocol === "mysql:" &&
			["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
			url.pathname.endsWith("_test") &&
			url.username &&
			url.password &&
			!url.search,
		"Use a password-protected loopback MySQL test database",
	);
	Object.assign(process.env, {
		DATABASE_URL: testUrl,
		RESEND_API_KEY: "",
		JWT_ISSUER: "journey-test",
		JWT_AUDIENCE: "journey-test-api",
		JWT_ACTIVE_KEY_ID: "test-key",
		JWT_KEYS: JSON.stringify({
			"test-key": randomBytes(32).toString("base64"),
		}),
	});
	const { createPrismaClient, prisma } = await import("../src/lib/prisma.js");
	const { accessTokens } = await import("../src/auth/index.js");
	const { default: legacyRoutes } =
		await import("../src/routes/journey.routes.js");
	const { default: lifecycleRoutes } =
		await import("../src/routes/journey-v2.routes.js");
	const { createPrismaGps } = await import("../src/journeys/prisma-gps.js");
	const { createPrismaJourneyLifecycle, prismaJourneyLifecycle } =
		await import("../src/journeys/prisma-lifecycle.js");
	const { requestErrorHandler } =
		await import("../src/middleware/request-error.middleware.js");
	const app = express();
	app.use((req, res, next) => {
		if (req.get("x-test-drop-response") === "yes") {
			const sendJson = res.json.bind(res);
			res.json = (body) => {
				if (res.statusCode !== 200) return sendJson(body);
				res.socket!.destroy();
				return res;
			};
		}
		next();
	});
	app.use("/api/v1/journeys", express.json({ limit: "1mb" }), legacyRoutes);
	app.use("/api/v2/journeys", lifecycleRoutes);
	app.use(requestErrorHandler);
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
	const emails = [
		`${randomUUID()}@example.test`,
		`${randomUUID()}@example.test`,
	];
	async function createAccount(email: string, verified = true) {
		const now = new Date();
		const expiry = new Date(now.getTime() + 3_600_000);
		const user = await prisma.user.create({
			data: {
				email,
				emailVerifiedAt: verified ? now : null,
				passwordHash: "integration fixture",
				authSessions: {
					create: {
						createdAt: now,
						lastActivityAt: now,
						inactiveExpiresAt: expiry,
						absoluteExpiresAt: expiry,
					},
				},
			},
			select: { id: true, authSessions: { select: { id: true } } },
		});
		const token = await accessTokens.sign({
			userId: user.id,
			sessionId: user.authSessions[0]!.id,
		});
		return { userId: user.id, token };
	}

	try {
		const owner = await createAccount(emails[0]!);
		const other = await createAccount(emails[1]!);
		const id = randomUUID();
		const path = "/v2/journeys/" + id;
		const start = {
			name: "Test journey",
			startedAt: "2020-11-19T00:00:00.123Z",
		};
		const at = "2020-11-19T00:30:00Z";
		const request = (
			method: string,
			endpoint: string,
			body?: object,
			token = owner.token,
		) =>
			fetch(base + endpoint, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				body: body && JSON.stringify(body),
			});
		const put = (body: object = start, token = owner.token) =>
			request("PUT", path, body, token);
		const transition = (body: object, token = owner.token) =>
			request("POST", path + "/transitions", body, token);
		const command = (
			action: string,
			expectedVersion: number,
			occurredAt = at,
		) => ({
			operationId: randomUUID(),
			action,
			expectedVersion,
			occurredAt,
		});
		const assertConflict = async (response: Response, code: string) => {
			assert.equal(response.status, 409);
			assert.deepEqual(await response.json(), { code });
		};

		await t.test(
			"requires a verified account and rejects malformed or future requests",
			async () => {
				const unverifiedEmail = `${randomUUID()}@example.test`;
				emails.push(unverifiedEmail);
				const unverified = await createAccount(unverifiedEmail, false);
				assert.equal((await put(start, "")).status, 401);
				assert.equal((await put(start, unverified.token)).status, 401);
				assert.equal(
					(await transition(command("pause", 0), unverified.token))
						.status,
					401,
				);
				assert.equal(
					(
						await put({
							...start,
							startedAt: new Date(
								Date.now() + 600_000,
							).toISOString(),
						})
					).status,
					400,
				);
				const malformed = await fetch(base + path, {
					method: "PUT",
					headers: {
						Authorization: `Bearer ${owner.token}`,
						"Content-Type": "application/json",
					},
					body: "{",
				});
				assert.equal(malformed.status, 400);
				assert.deepEqual(await malformed.json(), {
					message: "Invalid request",
				});
			},
		);

		await t.test(
			"concurrent creates, normalized retries and owner-scoped IDs",
			async () => {
				const repeated = await Promise.all([put(), put(), put()]);
				assert.deepEqual(
					repeated.map(({ status }) => status).sort(),
					[200, 200, 201],
				);
				const first = await repeated
					.find(({ status }) => status === 201)!
					.json();
				assert.deepEqual(first, {
					clientJourneyId: id,
					state: "RECORDING",
					version: 0,
					...start,
					finishedAt: null,
					discardedAt: null,
				});
				const retry = await put({
					name: " Test journey ",
					startedAt: "2020-11-19T01:00:00.1234+01:00",
				});
				assert.equal(retry.status, 200);
				assert.deepEqual(await retry.json(), first);
				await assertConflict(
					await put({ ...start, name: "Different" }),
					"CREATION_CONFLICT",
				);
				const missing = await request(
					"POST",
					"/v2/journeys/" + randomUUID() + "/transitions",
					command("pause", 0),
				);
				const foreign = await transition(
					command("pause", 0),
					other.token,
				);
				assert.equal(missing.status, 404);
				assert.equal(foreign.status, missing.status);
				assert.deepEqual(await foreign.json(), await missing.json());
				assert.equal((await put(start, other.token)).status, 201);
				assert.equal(
					await prisma.journey.count({
						where: { clientJourneyId: id },
					}),
					2,
				);
				assert.equal(
					(await put({ ...start, startedAt: "2020-11-19T00:00:00" }))
						.status,
					400,
				);
				assert.equal(
					(
						await request(
							"PUT",
							"/v2/journeys/A0000000-0000-4000-8000-000000000001",
							start,
						)
					).status,
					400,
				);
			},
		);

		await t.test(
			"transition receipts survive lost responses, stale versions and races",
			async () => {
				assert.equal(
					(await transition(command("finish", 0))).status,
					400,
				);
				await assertConflict(
					await transition(command("resume", 0)),
					"INVALID_TRANSITION",
				);
				await assertConflict(
					await transition(
						command("pause", 0, "2020-11-18T23:59:59Z"),
					),
					"INVALID_CHRONOLOGY",
				);
				assert.equal(
					(
						await transition(
							command(
								"pause",
								0,
								new Date(Date.now() + 600_000).toISOString(),
							),
						)
					).status,
					400,
				);
				const pause = command("pause", 0);
				await assert.rejects(
					fetch(base + path + "/transitions", {
						method: "POST",
						headers: {
							Authorization: `Bearer ${owner.token}`,
							"Content-Type": "application/json",
							"x-test-drop-response": "yes",
						},
						body: JSON.stringify(pause),
					}),
					TypeError,
				);
				const retry = await transition(pause);
				assert.equal(retry.status, 200);
				const receipt = await retry.json();
				assert.equal(receipt.state, "PAUSED");
				assert.equal(receipt.version, 1);
				assert.equal(
					(await transition(command("resume", 1))).status,
					200,
				);
				assert.deepEqual(
					await (await transition(pause)).json(),
					receipt,
				);
				await assertConflict(
					await transition({ ...pause, action: "resume" }),
					"OPERATION_CONFLICT",
				);
				await assertConflict(
					await transition(command("pause", 0)),
					"STALE_VERSION",
				);
				const race = await Promise.all([
					transition(command("pause", 2)),
					transition(command("pause", 2)),
				]);
				assert.deepEqual(
					race.map(({ status }) => status).sort(),
					[200, 409],
				);
				await assertConflict(
					race.find(({ status }) => status === 409)!,
					"STALE_VERSION",
				);
				assert.equal((await (await put()).json()).version, 3);
			},
		);

		await t.test(
			"independent MySQL connections serialize pause and resume against discard",
			async () => {
				const clients = [
					createPrismaClient(),
					createPrismaClient(),
				] as const;
				const repositories = clients.map(createPrismaJourneyLifecycle);
				try {
					for (const action of ["pause", "resume"] as const) {
						const raceId = randomUUID();
						const racePath = "/v2/journeys/" + raceId;
						assert.equal(
							(await request("PUT", racePath, start)).status,
							201,
						);
						const version = action === "pause" ? 0 : 1;
						if (action === "resume") {
							assert.equal(
								(
									await request(
										"POST",
										racePath + "/transitions",
										command("pause", 0),
									)
								).status,
								200,
							);
						}
						const commands = [action, "discard"] as const;
						const results = await Promise.all(
							commands.map((raceAction, index) =>
								repositories[index]!.transition(
									owner.userId,
									raceId,
									{
										operationId: randomUUID(),
										action: raceAction,
										expectedVersion: version,
										occurredAt: new Date(at),
									},
									randomBytes(32).toString("hex"),
								),
							),
						);
						const winners = results.flatMap((result) =>
							result && "receipt" in result
								? [result.receipt]
								: [],
						);
						assert.equal(winners.length, 1);
						assert.equal(winners[0]!.version, version + 1);
						assert.ok(
							results.some(
								(result) =>
									result &&
									"conflict" in result &&
									result.conflict === "STALE_VERSION",
							),
						);
						const persisted =
							await prisma.journey.findUniqueOrThrow({
								where: {
									clientJourneyId_userId: {
										clientJourneyId: raceId,
										userId: owner.userId,
									},
								},
								select: {
									lifecycleState: true,
									lifecycleVersion: true,
									_count: { select: { operations: true } },
								},
							});
						assert.deepEqual(persisted, {
							lifecycleState: winners[0]!.state,
							lifecycleVersion: version + 1,
							_count: { operations: version + 1 },
						});
					}
				} finally {
					await Promise.all(
						clients.map((client) => client.$disconnect()),
					);
				}
			},
		);

		const row = await prisma.journey.findUniqueOrThrow({
			where: {
				clientJourneyId_userId: {
					userId: owner.userId,
					clientJourneyId: id,
				},
			},
			select: { id: true },
		});

		await t.test(
			"v1 lists legacy data and rejects v2 detail and point operations",
			async () => {
				const legacy = await request("POST", "/v1/journeys", start);
				assert.equal(legacy.status, 201);
				const record = await legacy.json();
				assert.deepEqual(Object.keys(record).sort(), [
					"createdAt",
					"distanceKm",
					"finishedAt",
					"id",
					"name",
					"startedAt",
					"updatedAt",
					"userId",
				]);
				for (const [method, suffix, body] of [
					["GET", "", undefined],
					["PUT", "", { name: "Mutate" }],
					["DELETE", "", undefined],
					["GET", "/points", undefined],
					[
						"POST",
						"/points",
						{ latitude: 1, longitude: 2, recordedAt: at },
					],
					[
						"POST",
						"/points/bulk",
						{
							points: [
								{ latitude: 1, longitude: 2, recordedAt: at },
							],
						},
					],
					["DELETE", "/points", undefined],
				] as const) {
					assert.equal(
						(
							await request(
								method,
								"/v1/journeys/" + row.id + suffix,
								body,
							)
						).status,
						404,
					);
				}
				assert.deepEqual(
					await (await request("GET", "/v1/journeys")).json(),
					[record],
				);
				const legacyPath = "/v1/journeys/" + record.id;
				assert.deepEqual(
					await (await request("GET", legacyPath)).json(),
					{ ...record, points: [] },
				);
				assert.equal(
					(await request("PUT", "/v1/journeys/" + id, start)).status,
					404,
				);
				assert.equal(
					(
						await request(
							"POST",
							"/v1/journeys/" + id + "/transitions",
							command("finish", 3),
						)
					).status,
					404,
				);
				assert.equal(
					(await request("GET", legacyPath, undefined, other.token))
						.status,
					404,
				);
				assert.equal(
					(
						await request("POST", legacyPath + "/points/bulk", {
							points: [
								{
									latitude: 3,
									longitude: 4,
									recordedAt: "2020-11-19T00:31:00Z",
								},
							],
						})
					).status,
					201,
				);
				assert.equal(
					(
						await request("POST", legacyPath + "/points", {
							latitude: 1,
							longitude: 2,
							recordedAt: at,
						})
					).status,
					201,
				);
				assert.equal(
					(await request("PUT", legacyPath, { finishedAt: at }))
						.status,
					200,
				);
				const list = await request("GET", legacyPath + "/points");
				assert.equal(list.status, 200);
				const points = await list.json();
				assert.deepEqual(
					points.map((point: { latitude: number }) => point.latitude),
					[1, 3],
				);
				assert.equal(
					(await request("DELETE", legacyPath + "/points")).status,
					204,
				);
				assert.deepEqual(
					await (await request("GET", legacyPath + "/points")).json(),
					[],
				);
				assert.equal((await request("DELETE", legacyPath)).status, 204);
			},
		);

		await t.test(
			"discard purges coordinates, rolls back with its receipt and keeps a tombstone",
			async () => {
				await prisma.journeyPoint.create({
					data: {
						journeyId: row.id,
						latitude: 1,
						longitude: 2,
						recordedAt: new Date(at),
					},
				});
				const blocked = await transition({
					...command("finish", 3),
					finalSequence: 0,
				});
				assert.equal(blocked.status, 409);
				assert.deepEqual(await blocked.json(), {
					code: "POINTS_INCOMPLETE",
					finalSequence: 0,
					sequencesPresent: 0,
					highestSequence: null,
					unsequencedPoints: 1,
				});
				const discard = command("discard", 3);
				// Fail the receipt insert after the journey and points have changed.
				await assert.rejects(
					prismaJourneyLifecycle.transition(
						owner.userId,
						id,
						{
							...discard,
							action: "discard",
							occurredAt: new Date(at),
						},
						"x".repeat(65),
					),
					{ code: "P2000" },
				);
				assert.equal(
					await prisma.journeyPoint.count({
						where: { journeyId: row.id },
					}),
					1,
				);
				assert.equal(
					await prisma.journeyLifecycleOperation.count({
						where: {
							journeyId: row.id,
							operationId: discard.operationId,
						},
					}),
					0,
				);
				assert.equal((await (await put()).json()).state, "PAUSED");

				const success = await transition(discard);
				assert.equal(success.status, 200);
				const receipt = await success.json();
				assert.equal(receipt.state, "DISCARDED");
				assert.equal(receipt.version, 4);
				assert.deepEqual(
					await (await transition(discard)).json(),
					receipt,
				);
				await assertConflict(
					await transition(command("discard", 3)),
					"STALE_VERSION",
				);
				await assertConflict(
					await transition(command("discard", 4)),
					"INVALID_TRANSITION",
				);
				await assertConflict(
					await transition(command("resume", 4)),
					"INVALID_TRANSITION",
				);
				assert.equal(
					await prisma.journeyPoint.count({
						where: { journeyId: row.id },
					}),
					0,
				);
				const late = await put();
				assert.equal(late.status, 200);
				assert.deepEqual(await late.json(), {
					clientJourneyId: id,
					state: "DISCARDED",
					version: 4,
					name: null,
					startedAt: null,
					finishedAt: null,
					discardedAt: new Date(at).toISOString(),
				});
				assert.deepEqual(
					await (await request("GET", "/v1/journeys")).json(),
					[],
				);
				assert.equal(
					(await (await put(start, other.token)).json()).state,
					"RECORDING",
				);
			},
		);
		const point = (sequence: number) => ({
			clientPointId: randomUUID(),
			sequence,
			latitude: 51.5,
			longitude: -0.1,
			recordedAt: "2020-11-19T01:30:00.1234+01:00",
		});
		const upload = (
			journey: string,
			batchId: string,
			points: object[],
			token = owner.token,
		) =>
			request(
				"PUT",
				journey + "/point-batches/" + batchId,
				{ points },
				token,
			);
		const finish = (
			journey: string,
			finalSequence: number,
			expectedVersion = 0,
		) =>
			request("POST", journey + "/transitions", {
				...command("finish", expectedVersion),
				finalSequence,
			});

		await t.test("saved pages are bounded, stable and scoped to the authenticated owner", async () => {
			const root = "/v2/journeys";
			for (const bad of ["limit=0","limit=51","after=no","userId=" + other.userId]) {
				assert.equal((await request("GET", root + "?" + bad)).status, 400);
			}
			const ids = [randomUUID(), randomUUID()].sort();
			for (const key of ids) {
				const target = root + "/" + key;
				assert.equal((await request("PUT", target, start)).status, 201);
				assert.equal((await finish(target, 0)).status, 200);
			}
			const first = await (await request("GET", root + "?limit=1")).json();
			assert.equal(first.nextCursor, ids[0]);
			assert.equal(first.journeys.length, 1);
			const second = await (await request("GET", root + "?limit=1&after=" + first.nextCursor)).json();
			assert.equal(second.nextCursor, null);
			assert.deepEqual(second.journeys, [{ ...start, clientJourneyId: ids[1],
				version: 1, finalSequence: 0, finishedAt: new Date(at).toISOString() }]);
			assert.deepEqual(await (await request("GET", root, undefined, other.token)).json(),
				{ journeys: [], nextCursor: null });
		});

		await t.test(
			"point uploads are atomic, idempotent and cursor ordered",
			async () => {
				const journey = "/v2/journeys/" + randomUUID();
				assert.equal(
					(await request("PUT", journey, start)).status,
					201,
				);
				const one = point(1);
				const two = point(2);
				const three = point(3);
				const batchId = randomUUID();
				await assert.rejects(
					fetch(base + journey + "/point-batches/" + batchId, {
						method: "PUT",
						headers: {
							Authorization: `Bearer ${owner.token}`,
							"Content-Type": "application/json",
							"x-test-drop-response": "yes",
						},
						body: JSON.stringify({ points: [three, one] }),
					}),
					TypeError,
				);
				const retry = await upload(journey, batchId, [
					{ ...one, recordedAt: "2020-11-19T00:30:00.123Z" },
					three,
				]);
				assert.equal(retry.status, 200);
				assert.deepEqual(await retry.json(), {
					batchId,
					inserted: 2,
					alreadyPresent: 0,
				});
				await assertConflict(
					await upload(journey, batchId, [two]),
					"BATCH_CONFLICT",
				);
				const secondBatch = randomUUID();
				const repeated = await upload(journey, secondBatch, [one, one]);
				assert.equal(repeated.status, 200);
				assert.deepEqual(await repeated.json(), {
					batchId: secondBatch,
					inserted: 0,
					alreadyPresent: 1,
				});
				for (const conflicting of [
					{ ...one, sequence: 4 },
					{ ...one, clientPointId: randomUUID() },
					{ ...one, latitude: 42 },
					{ ...one, recordedAt: "2020-11-19T00:30:00.124Z" },
				]) {
					await assertConflict(
						await upload(journey, randomUUID(), [two, conflicting]),
						"POINT_CONFLICT",
					);
				}
				for (const conflicting of [
					{ ...two, sequence: 5 },
					{ ...two, clientPointId: randomUUID() },
				]) {
					await assertConflict(
						await upload(journey, randomUUID(), [two, conflicting]),
						"POINT_CONFLICT",
					);
				}
				const commandToFinish = {
					...command("finish", 0),
					finalSequence: 3,
				};
				const missing = await request(
					"POST",
					journey + "/transitions",
					commandToFinish,
				);
				assert.equal(missing.status, 409);
				assert.deepEqual(await missing.json(), {
					code: "POINTS_INCOMPLETE",
					finalSequence: 3,
					sequencesPresent: 2,
					highestSequence: 3,
					unsequencedPoints: 0,
				});
				const extra = await finish(journey, 1);
				assert.equal(extra.status, 409);
				assert.equal((await extra.json()).highestSequence, 3);
				const before = await request(
					"GET",
					journey + "/points?limit=1",
				);
				assert.equal(before.status, 200);
				const firstPage = await before.json();
				assert.deepEqual(firstPage, {
					points: [
						{ ...one, recordedAt: "2020-11-19T00:30:00.123Z" },
					],
					nextCursor: 1,
				});
				assert.equal(
					(await upload(journey, randomUUID(), [two])).status,
					200,
				);
				const page = await request(
					"GET",
					journey + "/points?after=1&limit=2",
				);
				assert.deepEqual(
					(await page.json()).points.map(
						(entry: { sequence: number }) => entry.sequence,
					),
					[2, 3],
				);
				const complete = await request(
					"POST",
					journey + "/transitions",
					commandToFinish,
				);
				assert.equal(complete.status, 200);
				const receipt = await complete.json();
				assert.equal(receipt.state, "FINISHED");
				assert.equal(receipt.finalSequence, 3);
				assert.deepEqual(
					await (
						await request(
							"POST",
							journey + "/transitions",
							commandToFinish,
						)
					).json(),
					receipt,
				);
				await assertConflict(
					await request("POST", journey + "/transitions", {
						...commandToFinish,
						finalSequence: 2,
					}),
					"OPERATION_CONFLICT",
				);
				const current = await (
					await request("PUT", journey, start)
				).json();
				assert.equal(current.finishedAt, new Date(at).toISOString());
				assert.equal(current.finalSequence, 3);
				await assertConflict(
					await upload(journey, randomUUID(), [point(4)]),
					"JOURNEY_TERMINAL",
				);
				assert.equal(
					(await upload(journey, batchId, [one, three])).status,
					200,
				);
				for (const foreign of [
					await request(
						"GET",
						journey + "/points",
						undefined,
						other.token,
					),
					await upload(journey, randomUUID(), [one], other.token),
				]) {
					assert.equal(foreign.status, 404);
					assert.deepEqual(await foreign.json(), {
						message: "Journey not found",
					});
				}
				const emptyJourney = "/v2/journeys/" + randomUUID();
				assert.equal(
					(await request("PUT", emptyJourney, start)).status,
					201,
				);
				assert.equal((await finish(emptyJourney, 0)).status, 200);
			},
		);

		await t.test(
			"point limits and database constraints preserve v1 compatibility",
			async () => {
				const journey = "/v2/journeys/" + randomUUID();
				assert.equal(
					(await request("PUT", journey, start)).status,
					201,
				);
				assert.equal(
					(
						await upload(
							journey,
							randomUUID(),
							Array.from({ length: 251 }, () => point(1)),
						)
					).status,
					400,
				);
				const oversized = await fetch(
					base + journey + "/point-batches/" + randomUUID(),
					{
						method: "PUT",
						headers: {
							Authorization: `Bearer ${owner.token}`,
							"Content-Type": "application/json",
						},
						body: " ".repeat(256 * 1024) + "{}",
					},
				);
				assert.equal(oversized.status, 413);
				assert.deepEqual(await oversized.json(), {
					code: "BATCH_BODY_TOO_LARGE",
				});
				assert.equal(
					(await request("GET", journey + "/points?limit=251"))
						.status,
					400,
				);
				const maxPoint = point(Number.MAX_SAFE_INTEGER);
				assert.equal(
					(await upload(journey, randomUUID(), [maxPoint])).status,
					200,
				);
				assert.equal(
					(await (await request("GET", journey + "/points")).json())
						.points[0].sequence,
					Number.MAX_SAFE_INTEGER,
				);
				assert.equal(
					(
						await upload(journey, randomUUID(), [
							point(Number.MAX_SAFE_INTEGER + 1),
						])
					).status,
					400,
				);
				assert.equal(
					(await finish(journey, Number.MAX_SAFE_INTEGER)).status,
					409,
				);
				const v1 = await request("POST", "/v1/journeys", start);
				const legacyId = (await v1.json()).id;
				const legacyPoint = {
					latitude: 1,
					longitude: 2,
					recordedAt: at,
				};
				const bulkBody = JSON.stringify({
					points: [legacyPoint, legacyPoint],
				});
				const bulk = await fetch(
					base + "/v1/journeys/" + legacyId + "/points/bulk",
					{
						method: "POST",
						headers: {
							Authorization: `Bearer ${owner.token}`,
							"Content-Type": "application/json",
						},
						body: " ".repeat(256 * 1024) + bulkBody,
					},
				);
				assert.equal(bulk.status, 201);
				const legacyPoints = await (
					await request("GET", "/v1/journeys/" + legacyId + "/points")
				).json();
				assert.equal(legacyPoints.length, 2);
				assert.ok(
					legacyPoints.every(
						(entry: object) =>
							!("sequence" in entry) &&
							!("clientPointId" in entry),
					),
				);
				const genericPoint = {
					...legacyPoint,
					recordedAt: new Date(at),
				};
				const clientId = journey.split("/").at(-1)!;
				const storedJourney = await prisma.journey.findUniqueOrThrow({
					where: {
						clientJourneyId_userId: {
							clientJourneyId: clientId,
							userId: owner.userId,
						},
					},
					select: { id: true },
				});
				for (const duplicate of [
					{ clientPointId: maxPoint.clientPointId, sequence: 1n },
					{
						clientPointId: randomUUID(),
						sequence: BigInt(maxPoint.sequence),
					},
				]) {
					await assert.rejects(
						prisma.journeyPoint.create({
							data: {
								...genericPoint,
								...duplicate,
								journeyId: storedJourney.id,
							},
						}),
						{ code: "P2002" },
					);
				}
				await assert.rejects(
					prisma.journeyPoint.create({
						data: {
							...genericPoint,
							clientPointId: randomUUID(),
							sequence: 0n,
							journeyId: storedJourney.id,
						},
					}),
				);

				for (const extra of [
					{},
					{ clientPointId: randomUUID(), sequence: 1n },
				]) {
					await assert.rejects(
						prisma.journeyPoint.create({
							data: {
								...genericPoint,
								...extra,
								journeyId: randomUUID(),
							},
						}),
						{ code: "P2003" },
					);
				}
				await assert.rejects(
					prisma.journeyPointBatch.create({
						data: {
							journeyId: randomUUID(),
							batchId: randomUUID(),
							fingerprint: "0".repeat(64),
							inserted: 1,
							alreadyPresent: 0,
						},
					}),
					{ code: "P2003" },
				);
			},
		);

		await t.test(
			"explicit pagination bounds and active empty pages",
			async () => {
				const journey = "/v2/journeys/" + randomUUID();
				assert.equal(
					(await request("PUT", journey, start)).status,
					201,
				);
				const empty = await request("GET", journey + "/points");
				assert.deepEqual(await empty.json(), {
					points: [],
					nextCursor: null,
				});
				assert.equal(
					(
						await request(
							"POST",
							journey + "/transitions",
							command("pause", 0),
						)
					).status,
					200,
				);
				assert.equal(
					(
						await upload(
							journey,
							randomUUID(),
							Array.from({ length: 250 }, (_, index) =>
								point(index + 1),
							),
						)
					).status,
					200,
				);
				assert.equal(
					(await upload(journey, randomUUID(), [point(251)])).status,
					200,
				);
				for (const [query, limit, cursor] of [
					["", 100, 100],
					["?limit=250", 250, 250],
					["?after=250", 1, null],
				] as const) {
					const response = await request(
						"GET",
						journey + "/points" + query,
					);
					assert.equal(response.status, 200);
					const page = await response.json();
					assert.equal(page.points.length, limit);
					assert.equal(page.nextCursor, cursor);
				}
				for (const query of [
					"after=-1",
					"after=1.1",
					"after=9007199254740992",
					"after=1&after=2",
				]) {
					const response = await request(
						"GET",
						journey + "/points?" + query,
					);
					assert.equal(response.status, 400);
					assert.deepEqual(await response.json(), {
						code: "INVALID_POINT_PAGE",
					});
				}
			},
		);

		await t.test(
			"a real MySQL row-lock timeout returns a retryable response without writes",
			async (subtest) => {
				const [{ waitSeconds }] = await prisma.$queryRaw<
					{ waitSeconds: bigint }[]
				>`SELECT @@innodb_lock_wait_timeout AS waitSeconds`;
				if (Number(waitSeconds) > 3) {
					subtest.skip(
						"Start the disposable MySQL server with innodb_lock_wait_timeout at most 3 seconds",
					);
					return;
				}
				const { lockJourney } =
					await import("../src/journeys/lock-journey.js");
				const clientJourneyId = randomUUID();
				const journey = "/v2/journeys/" + clientJourneyId;
				assert.equal(
					(await request("PUT", journey, start)).status,
					201,
				);
				const batchId = randomUUID();
				const points = [point(1)];
				const blocker = createPrismaClient();
				try {
					await blocker.$transaction(
						async (tx) => {
							assert.ok(
								await lockJourney(
									tx,
									owner.userId,
									clientJourneyId,
								),
							);
							const response = await upload(
								journey,
								batchId,
								points,
							);
							assert.equal(response.status, 503);
							assert.equal(
								response.headers.get("retry-after"),
								"1",
							);
							assert.deepEqual(await response.json(), {
								code: "JOURNEY_BUSY",
							});
						},
						{ timeout: 10_000 },
					);
					assert.deepEqual(
						await (
							await request("GET", journey + "/points")
						).json(),
						{ points: [], nextCursor: null },
					);
					const retry = await upload(journey, batchId, points);
					assert.equal(retry.status, 200);
					assert.deepEqual(await retry.json(), {
						batchId,
						inserted: 1,
						alreadyPresent: 0,
					});
				} finally {
					await blocker.$disconnect();
				}
			},
		);

		await t.test(
			"InnoDB rolls back the deadlock victim on independent connections",
			async () => {
				const { isJourneyContention, lockJourney } =
					await import("../src/journeys/lock-journey.js");
				const { Prisma } =
					await import("../src/generated/prisma/client.js");
				const journeyIds = [randomUUID(), randomUUID()] as const;
				for (const id of journeyIds) {
					assert.equal(
						(await request("PUT", "/v2/journeys/" + id, start))
							.status,
						201,
					);
				}
				const clients = [
					createPrismaClient(),
					createPrismaClient(),
				] as const;
				const bothHoldingLocks = Promise.withResolvers<void>();
				let acquired = 0;
				try {
					const results = await Promise.allSettled(
						clients.map((client, index) =>
							client.$transaction(async (tx) => {
								const own = await lockJourney(
									tx,
									owner.userId,
									journeyIds[index]!,
								);
								assert.ok(own);
								await tx.journey.update({
									where: { id: own.id },
									data: { distanceKm: 1 },
								});
								if (++acquired === 2)
									bothHoldingLocks.resolve();
								await bothHoldingLocks.promise;
								assert.ok(
									await lockJourney(
										tx,
										owner.userId,
										journeyIds[1 - index]!,
									),
								);
							}),
						),
					);
					assert.equal(
						results.filter(
							(result) => result.status === "fulfilled",
						).length,
						1,
					);
					const failure = results.find(
						(result) => result.status === "rejected",
					);
					assert.ok(
						failure?.reason instanceof
							Prisma.PrismaClientKnownRequestError,
					);
					assert.equal(isJourneyContention(failure.reason), true);
					const affected = await prisma.journey.count({
						where: {
							userId: owner.userId,
							clientJourneyId: { in: [...journeyIds] },
							distanceKm: 1,
						},
					});
					assert.equal(affected, 1);
				} finally {
					await Promise.all(
						clients.map((client) => client.$disconnect()),
					);
				}
			},
		);

		await t.test(
			"independent connections serialize uploads with uploads, finish and discard",
			async () => {
				const clients = [
					createPrismaClient(),
					createPrismaClient(),
				] as const;
				const left = createPrismaGps(clients[0]);
				const right = createPrismaGps(clients[1]);
				const transitionStore = createPrismaJourneyLifecycle(
					clients[1],
				);
				const digest = randomBytes(32).toString("hex");
				const connectionIds = await Promise.all(
					clients.map(
						(client) =>
							client.$queryRaw<
								{ id: bigint }[]
							>`SELECT CONNECTION_ID() AS id`,
					),
				);
				assert.notEqual(
					connectionIds[0]![0]!.id,
					connectionIds[1]![0]!.id,
				);
				async function newJourney() {
					const journeyId = randomUUID();
					assert.equal(
						(
							await request(
								"PUT",
								"/v2/journeys/" + journeyId,
								start,
							)
						).status,
						201,
					);
					return journeyId;
				}
				const gpsPoint = (sequence: number) => ({
					...point(sequence),
					recordedAt: new Date(at),
				});
				try {
					const journey = await newJourney();
					const first = gpsPoint(1);
					const batchId = randomUUID();
					const identical = await Promise.all([
						left.upload(
							owner.userId,
							journey,
							batchId,
							[first],
							digest,
						),
						right.upload(
							owner.userId,
							journey,
							batchId,
							[first],
							digest,
						),
					]);
					assert.deepEqual(identical, [
						{
							receipt: {
								batchId,
								inserted: 1,
								alreadyPresent: 0,
							},
						},
						{
							receipt: {
								batchId,
								inserted: 1,
								alreadyPresent: 0,
							},
						},
					]);
					const conflicting = await Promise.all([
						left.upload(
							owner.userId,
							journey,
							randomUUID(),
							[gpsPoint(2)],
							digest,
						),
						right.upload(
							owner.userId,
							journey,
							randomUUID(),
							[gpsPoint(2)],
							digest,
						),
					]);
					assert.equal(
						conflicting.filter(
							(result) => result && "receipt" in result,
						).length,
						1,
					);
					assert.ok(
						conflicting.some(
							(result) =>
								result &&
								"conflict" in result &&
								result.conflict === "POINT_CONFLICT",
						),
					);
					await assert.rejects(
						left.upload(
							owner.userId,
							journey,
							randomUUID(),
							[gpsPoint(3)],
							"x".repeat(65),
						),
						{ code: "P2000" },
					);
					assert.deepEqual(
						(
							await left.list(owner.userId, journey, 0, 250)
						)?.points.map((entry) => entry.sequence),
						[1, 2],
					);
					for (const action of ["finish", "discard"] as const) {
						const target = await newJourney();
						const uploadId = randomUUID();
						const [batch, terminal] = await Promise.all([
							left.upload(
								owner.userId,
								target,
								uploadId,
								[first],
								digest,
							),
							transitionStore.transition(
								owner.userId,
								target,
								{
									operationId: randomUUID(),
									expectedVersion: 0,
									occurredAt: new Date(at),
									...(action === "finish"
										? { action, finalSequence: 0 }
										: { action }),
								},
								digest,
							),
						]);
						assert.ok(batch && terminal);
						const page = await left.list(
							owner.userId,
							target,
							0,
							250,
						);
						if ("receipt" in terminal) {
							assert.equal(page?.points.length, 0);
							assert.deepEqual(
								await left.upload(
									owner.userId,
									target,
									randomUUID(),
									[first],
									digest,
								),
								{ conflict: "JOURNEY_TERMINAL" },
							);
							if ("receipt" in batch) {
								assert.equal(action, "discard");
								assert.deepEqual(
									await left.upload(
										owner.userId,
										target,
										uploadId,
										[first],
										digest,
									),
									batch,
								);
							} else
								assert.deepEqual(batch, {
									conflict: "JOURNEY_TERMINAL",
								});
						} else {
							assert.equal(action, "finish");
							assert.equal(
								terminal.conflict,
								"POINTS_INCOMPLETE",
							);
							assert.ok("receipt" in batch);
							assert.equal(page?.points.length, 1);
						}
					}
				} finally {
					await Promise.all(
						clients.map((client) => client.$disconnect()),
					);
				}
			},
		);

		await t.test(
			"constraints reject orphaned journeys and cascade account deletion",
			async () => {
				const legacyData = {
					name: "Legacy",
					startedAt: new Date(start.startedAt),
				};
				for (const data of [
					legacyData,
					{
						...legacyData,
						clientJourneyId: randomUUID(),
						protocolVersion: 2,
					},
				]) {
					await assert.rejects(
						prisma.journey.create({
							data: { ...data, userId: randomUUID() },
						}),
						{ code: "P2003" },
					);
				}
				const legacy = await Promise.all(
					[0, 1].map(() =>
						prisma.journey.create({
							data: { ...legacyData, userId: owner.userId },
							select: {
								id: true,
								clientJourneyId: true,
								protocolVersion: true,
							},
						}),
					),
				);
				assert.ok(
					legacy.every(
						(journey) =>
							journey.clientJourneyId === null &&
							journey.protocolVersion === 1,
					),
				);
				assert.notEqual(legacy[0]!.id, legacy[1]!.id);
				await assert.rejects(
					prisma.journey.create({
						data: {
							...legacyData,
							userId: owner.userId,
							clientJourneyId: id,
							protocolVersion: 2,
						},
					}),
					{ code: "P2002" },
				);
				const otherJourney = await prisma.journey.findUniqueOrThrow({
					where: {
						clientJourneyId_userId: {
							clientJourneyId: id,
							userId: other.userId,
						},
					},
					select: { id: true },
				});
				await prisma.journeyPoint.create({
					data: {
						journeyId: legacy[0]!.id,
						latitude: 1,
						longitude: 2,
						recordedAt: new Date(at),
					},
				});
				assert.ok(
					await prisma.journeyLifecycleOperation.count({
						where: { journeyId: row.id },
					}),
				);
				const ownerBatch =
					await prisma.journeyPointBatch.findFirstOrThrow({
						where: { journey: { userId: owner.userId } },
						select: { journeyId: true, batchId: true },
					});
				const batchJourney = await prisma.journey.findUniqueOrThrow({
					where: { id: ownerBatch.journeyId },
					select: { clientJourneyId: true },
				});
				await prisma.user.delete({ where: { id: owner.userId } });
				const deletedPath =
					"/v2/journeys/" + batchJourney.clientJourneyId;
				assert.equal(
					(await request("GET", deletedPath + "/points")).status,
					401,
				);
				assert.equal(
					(await upload(deletedPath, ownerBatch.batchId, [point(1)]))
						.status,
					401,
				);
				assert.equal(
					(
						await request(
							"GET",
							deletedPath + "/points",
							undefined,
							other.token,
						)
					).status,
					404,
				);

				assert.equal(
					await prisma.journeyPointBatch.count({ where: ownerBatch }),
					0,
				);
				assert.equal(
					await prisma.journey.count({
						where: { userId: owner.userId },
					}),
					0,
				);
				assert.equal(
					await prisma.journeyLifecycleOperation.count({
						where: { journeyId: row.id },
					}),
					0,
				);
				assert.equal(
					await prisma.journeyPoint.count({
						where: { journeyId: legacy[0]!.id },
					}),
					0,
				);
				assert.equal(
					await prisma.journey.count({
						where: { id: otherJourney.id },
					}),
					1,
				);
			},
		);
	} finally {
		await new Promise<void>((done) => server.close(() => done()));
		try {
			await prisma.user.deleteMany({ where: { email: { in: emails } } });
		} finally {
			await prisma.$disconnect();
		}
	}
});

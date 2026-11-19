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
	const { createPrismaJourneyLifecycle, prismaJourneyLifecycle } =
		await import("../src/journeys/prisma-lifecycle.js");
	const { requestErrorHandler } =
		await import("../src/middleware/request-error.middleware.js");
	const app = express();
	app.use(express.json());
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
	app.use("/api/v1/journeys", legacyRoutes);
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
				await assertConflict(
					await transition(command("finish", 0)),
					"FINISH_UNAVAILABLE",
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
				await assertConflict(
					await transition(command("finish", 3)),
					"FINISH_UNAVAILABLE",
				);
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
				await prisma.user.delete({ where: { id: owner.userId } });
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

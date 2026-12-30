import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import test, { before } from "node:test";
import { decodeJwt } from "jose";

function restartComposeDatabase(url: URL) {
	const endpoint =
		process.env.DOCKER_HOST ||
		execFileSync(
			"docker",
			["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
			{
				encoding: "utf8",
			},
		).trim();
	assert.ok(
		endpoint.startsWith("unix://"),
		"Use a local Docker Unix socket to run this test",
	);
	const compose = (...args: string[]) =>
		execFileSync(
			"docker",
			["--host", endpoint, "compose", "--file", "compose.yaml", ...args],
			{
				encoding: "utf8",
				env: {
					...process.env,
					DOCKER_HOST: undefined,
					DOCKER_CONTEXT: undefined,
				},
			},
		).trim();
	const address = compose("port", "mysql", "3306");
	assert.ok(
		url.hostname === "127.0.0.1" &&
			address === `127.0.0.1:${url.port || "3306"}`,
		"Use the loopback port published by the local Compose MySQL service",
	);
	const healthAccount = compose(
		"exec",
		"-T",
		"mysql",
		"printenv",
		"MYSQL_USER",
	);
	assert.ok(
		decodeURIComponent(url.username) !== healthAccount,
		"Use a separate test account so the Compose health check cannot warm its authentication cache",
	);
	compose("restart", "mysql");
	compose(
		"up",
		"-d",
		"--no-recreate",
		"--wait",
		"--wait-timeout",
		"120",
		"mysql",
	);
}

const requireTls = process.env.MYSQL_TEST_REQUIRE_TLS === "1";
const restartCompose = process.env.MYSQL_TEST_RESTART_COMPOSE === "1";

before(() => {
	const testUrl = process.env.MYSQL_TEST_DATABASE_URL;
	assert.ok(
		testUrl,
		"Set MYSQL_TEST_DATABASE_URL to a disposable local database",
	);
	const url = new URL(testUrl);
	assert.ok(
		url.protocol === "mysql:" &&
			["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
			url.pathname.endsWith("_test") &&
			url.username &&
			url.password &&
			!url.search,
		"Use a password-protected loopback MySQL database with a name ending in _test",
	);
	if (requireTls) {
		assert.ok(
			!restartCompose && process.env.MYSQL_TLS_CA_FILE?.trim(),
			"Run verified TLS separately from the cold RSA authentication check",
		);
	}
	if (restartCompose) {
		restartComposeDatabase(url);
		process.env.MYSQL_TLS_CA_FILE = "";
	}
	process.env.DATABASE_URL = testUrl;
	process.env.RESEND_API_KEY = "";

	process.env.JWT_ISSUER = "track-me-integration";
	process.env.JWT_AUDIENCE = "track-me-integration-api";
	process.env.JWT_ACTIVE_KEY_ID = "test-key";
	process.env.JWT_KEYS = JSON.stringify({
		"test-key": randomBytes(32).toString("base64"),
	});
	process.env.AUTH_TRUST_PROXY = "false";
});

test("A fresh password-authenticated MySQL connection preserves journey data and constraints", async () => {
	const { prisma } = await import("../src/lib/prisma.js");
	const email = `${randomUUID()}@example.test`;
	const otherEmail = `${randomUUID()}@example.test`;

	try {
		if (restartCompose || requireTls) {
			const [server] = await prisma.$queryRaw<
				{ version: string }[]
			>`SELECT VERSION() AS version`;
			assert.match(
				server?.version ?? "",
				/^8\.4\./,
				"Expected MySQL 8.4",
			);
		}
		if (requireTls) {
			const [cipher] = await prisma.$queryRaw<
				{ Value: string }[]
			>`SHOW SESSION STATUS LIKE 'Ssl_cipher'`;
			assert.ok(
				cipher?.Value?.trim(),
				"Expected an encrypted MySQL session",
			);
		}
		const owner = await prisma.user.upsert({
			where: { email },
			create: { email },
			update: {},
		});
		await assert.rejects(prisma.user.create({ data: { email } }), {
			code: "P2002",
		});
		const startedAt = new Date("2026-11-18T12:34:56.789+02:00");
		const name = "a".repeat(198) + "🚲";
		const journey = await prisma.journey.create({
			data: { userId: owner.id, name, startedAt },
		});
		await assert.rejects(
			prisma.journey.create({
				data: { userId: randomUUID(), name, startedAt },
			}),
			{ code: "P2003" },
		);
		const point = {
			latitude: 51.501,
			longitude: -0.142,
			recordedAt: startedAt,
		};
		await assert.rejects(
			prisma.journeyPoint.create({
				data: { ...point, journeyId: randomUUID() },
			}),
			{ code: "P2003" },
		);
		const { count } = await prisma.journeyPoint.createMany({
			data: [{ ...point, journeyId: journey.id }],
		});
		assert.equal(count, 1);

		const stored = await prisma.journey.findFirstOrThrow({
			where: { id: journey.id, user: { email } },
			include: { points: true },
		});
		assert.equal(stored.name, name);
		assert.equal(stored.finishedAt, null);
		assert.deepEqual(stored.startedAt, startedAt);
		assert.deepEqual(stored.points[0]?.recordedAt, startedAt);
		assert.equal(
			await prisma.journey.findFirst({
				where: {
					id: journey.id,
					user: { email: otherEmail },
				},
			}),
			null,
		);

		const finishedAt = new Date("2026-11-18T10:45:05.321Z");
		await prisma.journey.update({
			where: { id: journey.id },
			data: { finishedAt, distanceKm: 1.25 },
		});
		const finished = await prisma.journey.findUniqueOrThrow({
			where: { id: journey.id },
		});
		assert.deepEqual(finished.finishedAt, finishedAt);
		assert.equal(finished.distanceKm, 1.25);

		await prisma.journey.delete({ where: { id: journey.id } });
		assert.equal(
			await prisma.journeyPoint.count({
				where: { journeyId: journey.id },
			}),
			0,
		);

		const second = await prisma.journey.create({
			data: {
				userId: owner.id,
				name,
				startedAt,
				points: { create: point },
			},
		});
		await prisma.user.delete({ where: { id: owner.id } });
		assert.equal(
			await prisma.journey.count({ where: { userId: owner.id } }),
			0,
		);
		assert.equal(
			await prisma.journeyPoint.count({
				where: { journeyId: second.id },
			}),
			0,
		);
	} finally {
		try {
			await prisma.user.deleteMany({ where: { email } });
		} finally {
			await prisma.$disconnect();
		}
	}
});

test("local registration, JWT authentication and journey isolation use MySQL", async () => {
	const { prisma } = await import("../src/lib/prisma.js");
	const { default: authRoutes } =
		await import("../src/routes/auth.routes.js");
	const { default: journeyRoutes } =
		await import("../src/routes/journey.routes.js");
	const { default: profileRoutes } =
		await import("../src/routes/profile.routes.js");

	const app = express();
	app.set("trust proxy", 1);
	app.use("/auth", authRoutes);
	app.use(express.json());
	app.use("/journeys", journeyRoutes);
	app.use("/profile", profileRoutes);
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const request = (
		path: string,
		method = "GET",
		body?: unknown,
		token?: string,
	) =>
		fetch(base + path, {
			method,
			headers: {
				...(body === undefined
					? {}
					: { "Content-Type": "application/json" }),
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});

	const ownerEmail = `${randomUUID()}@example.test`;
	const otherEmail = `${randomUUID()}@example.test`;
	const unknownEmail = `${randomUUID()}@example.test`;
	const password = "integration-only secure passphrase";
	try {
		assert.equal((await request("/auth/me")).status, 401);
		assert.equal((await request("/journeys")).status, 401);
		const malformed = await fetch(base + "/auth/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: '{"password":"private invalid JSON',
		});
		assert.equal(malformed.status, 400);
		assert.deepEqual(await malformed.json(), {
			message: "Invalid authentication request",
		});

		const registrations = await Promise.all([
			request("/auth/register", "POST", {
				email: ` ${ownerEmail.toUpperCase()} `,
				password,
			}),
			request("/auth/register", "POST", { email: ownerEmail, password }),
		]);
		for (const response of registrations) {
			assert.equal(response.status, 202);
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.deepEqual(await response.json(), {
				message: "Registration request accepted",
			});
		}
		const owner = await prisma.user.findUniqueOrThrow({
			where: { email: ownerEmail },
		});
		assert.match(
			owner.passwordHash ?? "",
			/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/,
		);
		assert.equal(
			await prisma.user.count({ where: { email: ownerEmail } }),
			1,
		);
		assert.equal(owner.emailVerifiedAt, null);

		const verifiedAt = new Date("2026-11-18T10:00:00.000Z");
		const verifiedOwner = await prisma.user.update({
			where: { id: owner.id },
			data: { name: "Existing account", emailVerifiedAt: verifiedAt },
		});
		const duplicate = await request("/auth/register", "POST", {
			email: ownerEmail,
			password: "a different secure passphrase",
		});
		assert.equal(duplicate.status, 202);
		assert.deepEqual(await duplicate.json(), {
			message: "Registration request accepted",
		});
		assert.deepEqual(
			await prisma.user.findUniqueOrThrow({
				where: { email: ownerEmail },
			}),
			verifiedOwner,
		);

		for (const email of [ownerEmail, unknownEmail]) {
			const failed = await request("/auth/login", "POST", {
				email,
				password: "invalid",
			});
			assert.equal(failed.status, 401);
			assert.deepEqual(await failed.json(), {
				message: "Invalid email or password",
			});
		}

		const registered = await request("/auth/register", "POST", {
			email: otherEmail,
			password,
		});
		assert.equal(registered.status, 202);
		await prisma.user.update({
			where: { email: otherEmail },
			data: { emailVerifiedAt: new Date() },
		});
		for (const index of [0, 1]) {
			const invalidRegistration = await fetch(base + "/auth/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Forwarded-For": `203.0.113.${index + 1}`,
				},
				body: JSON.stringify({
					email: `${randomUUID()}@example.test`,
					password: "short",
				}),
			});
			assert.equal(invalidRegistration.status, index === 0 ? 400 : 429);
		}
		const getToken = async (email: string) => {
			const response = await request("/auth/login", "POST", {
				email,
				password,
			});
			assert.equal(response.status, 200);
			const data = (await response.json()) as {
				accessToken: string;
				refreshToken: string;
				tokenType: string;
				expiresIn: number;
			};
			assert.equal(data.tokenType, "Bearer");
			assert.equal(data.expiresIn, 900);
			return data;
		};
		const { accessToken: ownerToken, refreshToken: ownerRefresh } =
			await getToken(ownerEmail.toUpperCase());
		const { accessToken: otherToken, refreshToken: otherRefresh } =
			await getToken(otherEmail);
		const me = await request("/auth/me", "GET", undefined, ownerToken);
		assert.equal(me.status, 200);
		const account = (await me.json()) as Record<string, unknown>;
		assert.equal(account.id, owner.id);
		assert.equal(account.email, ownerEmail);
		assert.equal(account.emailVerifiedAt, verifiedAt.toISOString());
		assert.ok(!("passwordHash" in account));
		assert.equal(
			(await request("/profile", "PUT", { name: "New Name" }, ownerToken))
				.status,
			200,
		);

		const now = new Date().toISOString();
		const created = await request(
			"/journeys",
			"POST",
			{ name: "Owner only", startedAt: now },
			ownerToken,
		);
		assert.equal(created.status, 201);
		const journey = (await created.json()) as {
			id: string;
			userId: string;
		};
		assert.equal(journey.userId, owner.id);
		const path = `/journeys/${journey.id}`;
		const point = { latitude: 1, longitude: 2, recordedAt: now };
		assert.deepEqual(
			await (
				await request("/journeys", "GET", undefined, otherToken)
			).json(),
			[],
		);
		assert.equal(
			(await request(path + "/points", "POST", point, ownerToken)).status,
			201,
		);
		for (const [method, suffix, body] of [
			["GET", "", undefined],
			["PUT", "", { name: "Changed" }],
			["DELETE", "", undefined],
			["GET", "/points", undefined],
			["POST", "/points", point],
			["POST", "/points/bulk", { points: [point] }],
			["DELETE", "/points", undefined],
		] as const) {
			assert.equal(
				(await request(path + suffix, method, body, otherToken)).status,
				404,
				`${method} ${suffix}`,
			);
		}
		assert.equal(
			(await request(path, "GET", undefined, ownerToken)).status,
			200,
		);

		await prisma.user.update({
			where: { email: otherEmail },
			data: { disabledAt: new Date() },
		});
		for (const protectedPath of ["/auth/me", "/profile", "/journeys"]) {
			assert.equal(
				(await request(protectedPath, "GET", undefined, otherToken))
					.status,
				401,
			);
		}
		assert.equal(
			(
				await request("/auth/refresh", "POST", {
					refreshToken: otherRefresh,
				})
			).status,
			401,
		);
		const disabledLogin = await request("/auth/login", "POST", {
			email: otherEmail,
			password,
		});
		assert.equal(disabledLogin.status, 401);
		assert.deepEqual(await disabledLogin.json(), {
			message: "Invalid email or password",
		});

		await prisma.user.delete({ where: { id: owner.id } });
		for (const protectedPath of ["/auth/me", "/profile", path]) {
			assert.equal(
				(await request(protectedPath, "GET", undefined, ownerToken))
					.status,
				401,
			);
		}
		assert.equal(
			(
				await request("/auth/refresh", "POST", {
					refreshToken: ownerRefresh,
				})
			).status,
			401,
		);
		assert.equal(
			await prisma.authSession.count({ where: { userId: owner.id } }),
			0,
		);

		for (let i = 0; i < 9; i++) {
			assert.equal(
				(
					await request("/auth/login", "POST", {
						email: unknownEmail,
						password: "invalid",
					})
				).status,
				401,
			);
		}
		assert.equal(
			(
				await request("/auth/login", "POST", {
					email: unknownEmail.toUpperCase(),
					password: "invalid",
				})
			).status,
			429,
		);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		try {
			await prisma.user.deleteMany({
				where: { email: { in: [ownerEmail, otherEmail] } },
			});
		} finally {
			await prisma.$disconnect();
		}
	}
});

interface IssuedTokens {
	accessToken: string;
	refreshToken: string;
}

test("device sessions rotate, revoke and enforce ownership and expiry", async (t) => {
	const { prisma, createPrismaClient } = await import("../src/lib/prisma.js");
	const { default: authRoutes } =
		await import("../src/routes/auth.routes.js");
	const { passwords } = await import("../src/auth/passwords.js");
	const { accessTokens } = await import("../src/auth/index.js");
	const { refreshTokens } = await import("../src/auth/refresh-tokens.js");
	const { prismaSessions, createPrismaSessions } =
		await import("../src/auth/prisma-sessions.js");

	const app = express();
	app.use((req, res, next) => {
		if (
			req.path === "/auth/refresh" &&
			req.get("x-test-drop-response") === "yes"
		) {
			const send = res.json.bind(res);
			res.json = (body) => {
				if (res.statusCode !== 200) return send(body);
				res.socket!.destroy();
				return res;
			};
		}
		next();
	});
	app.use("/auth", authRoutes);
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth`;
	const request = (
		method: string,
		path: string,
		body?: object,
		token?: string,
	) =>
		fetch(base + path, {
			method,
			headers: {
				...(token ? { Authorization: `Bearer ${token}` } : {}),
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			body: body && JSON.stringify(body),
		});

	const email = `${randomUUID()}@example.test`;
	const otherEmail = `${randomUUID()}@example.test`;
	const password = "integration-only device password";
	const dayMs = 86_400_000;
	const sessionId = (tokens: IssuedTokens) =>
		decodeJwt(tokens.accessToken).sid as string;
	const login = async (deviceName: string, address = email) => {
		const response = await request("POST", "/login", {
			email: address,
			password,
			deviceName,
		});
		assert.equal(response.status, 200);
		const tokens = (await response.json()) as IssuedTokens;
		assert.match(tokens.refreshToken, /^[A-Za-z0-9_-]{43}$/);
		assert.equal(response.headers.get("cache-control"), "no-store");
		return tokens;
	};
	const seedDevice = async (
		userId: string,
		deviceName: string,
		passwordHash: string,
	) => {
		const { token, digest } = refreshTokens.generate();
		const identity = await prismaSessions.start(
			userId,
			passwordHash,
			deviceName,
			digest,
		);
		assert.ok(identity);
		return {
			accessToken: await accessTokens.sign(identity),
			refreshToken: token,
		};
	};

	const refresh = (refreshToken: string) =>
		request("POST", "/refresh", { refreshToken });
	const me = (tokens: IssuedTokens) =>
		request("GET", "/me", undefined, tokens.accessToken);
	const denyRefresh = async (token: string) => {
		const response = await refresh(token);
		assert.equal(response.status, 401);
		assert.deepEqual(await response.json(), {
			message: "Invalid refresh token",
		});
	};

	try {
		const passwordHash = await passwords.hash(password);
		const user = await prisma.user.create({
			data: { email, passwordHash, emailVerifiedAt: new Date() },
		});
		await prisma.user.create({
			data: {
				email: otherEmail,
				passwordHash,
				emailVerifiedAt: new Date(),
			},
		});
		const phone = await login("Phone");
		const tablet = await login("Tablet");
		const foreign = await login("Foreign", otherEmail);

		await t.test(
			"login stores only digests and lists only the caller's devices",
			async () => {
				assert.equal((await request("GET", "/sessions")).status, 401);
				const session = await prisma.authSession.findUniqueOrThrow({
					where: { id: sessionId(phone) },
					include: { refreshTokens: true },
				});
				assert.equal(session.userId, user.id);
				assert.equal(session.deviceName, "Phone");
				assert.equal(
					session.inactiveExpiresAt.getTime() -
						session.createdAt.getTime(),
					30 * dayMs,
				);
				assert.equal(
					session.absoluteExpiresAt.getTime() -
						session.createdAt.getTime(),
					90 * dayMs,
				);
				assert.equal(session.refreshTokens.length, 1);
				assert.deepEqual(
					Buffer.from(session.refreshTokens[0]!.digest),
					Buffer.from(refreshTokens.digest(phone.refreshToken)),
				);
				const response = await request(
					"GET",
					"/sessions",
					undefined,
					phone.accessToken,
				);
				assert.equal(response.status, 200);
				const sessions = (await response.json()) as {
					id: string;
					current: boolean;
					deviceName: string;
				}[];
				assert.deepEqual(
					new Set(sessions.map(({ id }) => id)),
					new Set([sessionId(phone), sessionId(tablet)]),
				);
				assert.equal(
					sessions.find(({ current }) => current)?.id,
					sessionId(phone),
				);
				assert.deepEqual(Object.keys(sessions[0]!).sort(), [
					"absoluteExpiresAt",
					"createdAt",
					"current",
					"deviceName",
					"id",
					"inactiveExpiresAt",
					"lastActivityAt",
				]);
				const [header, , signature] = phone.accessToken.split(".");
				const modified = Buffer.from(
					JSON.stringify({
						...decodeJwt(phone.accessToken),
						sid: sessionId(tablet),
					}),
				).toString("base64url");
				assert.equal(
					(
						await request(
							"GET",
							"/me",
							undefined,
							`${header}.${modified}.${signature}`,
						)
					).status,
					401,
				);
				const forgedPair = await accessTokens.sign({
					userId: user.id,
					sessionId: sessionId(foreign),
				});
				assert.equal(
					(await request("GET", "/me", undefined, forgedPair)).status,
					401,
				);
				for (const id of [sessionId(foreign), randomUUID()]) {
					const denied = await request(
						"DELETE",
						"/sessions/" + id,
						undefined,
						phone.accessToken,
					);
					assert.equal(denied.status, 404);
					assert.deepEqual(await denied.json(), {
						message: "Session not found",
					});
				}
				assert.equal((await me(foreign)).status, 200);
			},
		);

		await t.test(
			"successful rotation retains history and replay revokes only that family",
			async () => {
				await denyRefresh("malformed");
				await denyRefresh(refreshTokens.generate().token);
				const response = await refresh(phone.refreshToken);
				assert.equal(response.status, 200);
				const next = (await response.json()) as IssuedTokens;
				assert.notEqual(next.refreshToken, phone.refreshToken);
				assert.equal(sessionId(next), sessionId(phone));
				assert.equal(
					await prisma.refreshToken.count({
						where: { sessionId: sessionId(phone) },
					}),
					2,
				);
				assert.equal((await me(next)).status, 200);
				const replay = await request(
					"POST",
					"/refresh",
					{ refreshToken: phone.refreshToken },
					tablet.accessToken,
				);
				assert.equal(replay.status, 401);
				assert.deepEqual(await replay.json(), {
					message: "Invalid refresh token",
				});
				assert.equal((await me(phone)).status, 401);
				assert.equal((await me(next)).status, 401);
				await denyRefresh(next.refreshToken);
				assert.equal((await me(tablet)).status, 200);
			},
		);

		await t.test(
			"simultaneous refreshes commit at most one successor before revoking the family",
			async () => {
				const device = await login("Concurrent");
				const responses = await Promise.all([
					refresh(device.refreshToken),
					refresh(device.refreshToken),
				]);
				assert.deepEqual(
					responses.map(({ status }) => status).sort(),
					[200, 401],
				);
				const winner = (await responses
					.find(({ status }) => status === 200)!
					.json()) as IssuedTokens;
				assert.equal(
					await prisma.refreshToken.count({
						where: { sessionId: sessionId(device) },
					}),
					2,
				);
				await denyRefresh(winner.refreshToken);
				assert.equal((await me(winner)).status, 401);
			},
		);

		await t.test(
			"independent MySQL pools serialize rotation and a stale actor cannot revoke other sessions",
			async () => {
				const digest = refreshTokens.generate().digest;
				const identity = await prismaSessions.start(
					user.id,
					passwordHash,
					"Independent pools",
					digest,
				);
				assert.ok(identity);
				const first = createPrismaClient();
				const second = createPrismaClient();
				try {
					const ids = await Promise.all(
						[first, second].map(
							(db) =>
								db.$queryRaw<
									{ id: bigint }[]
								>`SELECT CONNECTION_ID() AS id`,
						),
					);
					assert.notEqual(ids[0]?.[0]?.id, ids[1]?.[0]?.id);
					const results = await Promise.all(
						[first, second].map((db) =>
							createPrismaSessions(db).rotate(
								digest,
								refreshTokens.generate().digest,
							),
						),
					);
					assert.equal(results.filter(Boolean).length, 1);
					assert.equal(
						await prisma.refreshToken.count({
							where: { sessionId: identity.sessionId },
						}),
						2,
					);
					assert.ok(
						(
							await prisma.authSession.findUniqueOrThrow({
								where: { id: identity.sessionId },
							})
						).revokedAt,
					);
					assert.equal(await prismaSessions.endAll(identity), false);
					assert.equal(
						await prismaSessions.end(identity, sessionId(tablet)),
						null,
					);
					assert.equal((await me(tablet)).status, 200);
					assert.equal((await me(foreign)).status, 200);
				} finally {
					await Promise.all([
						first.$disconnect(),
						second.$disconnect(),
					]);
				}
			},
		);

		await t.test(
			"a retry after a committed refresh response is lost revokes only its family",
			async () => {
				const device = await seedDevice(
					user.id,
					"Lost response",
					passwordHash,
				);
				const response = fetch(base + "/refresh", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"x-test-drop-response": "yes",
					},
					body: JSON.stringify({ refreshToken: device.refreshToken }),
				});
				await assert.rejects(response, TypeError);
				const id = sessionId(device);
				assert.equal(
					await prisma.refreshToken.count({
						where: { sessionId: id },
					}),
					2,
				);
				assert.equal(
					(
						await prisma.authSession.findUniqueOrThrow({
							where: { id },
						})
					).revokedAt,
					null,
				);
				await denyRefresh(device.refreshToken);
				assert.equal((await me(device)).status, 401);
				assert.equal((await me(tablet)).status, 200);
				assert.equal((await me(foreign)).status, 200);
			},
		);

		await t.test(
			"replaying history after session expiry is denied without recording a new revocation",
			async () => {
				const device = await seedDevice(
					user.id,
					"Expired replay",
					passwordHash,
				);
				const response = await refresh(device.refreshToken);
				assert.equal(response.status, 200);
				const successor = (await response.json()) as IssuedTokens;
				const id = sessionId(device);
				await prisma.authSession.update({
					where: { id },
					data: { absoluteExpiresAt: new Date(0) },
				});
				await denyRefresh(device.refreshToken);
				assert.equal(
					(
						await prisma.authSession.findUniqueOrThrow({
							where: { id },
						})
					).revokedAt,
					null,
				);
				assert.equal(
					await prisma.refreshToken.count({
						where: { sessionId: id },
					}),
					2,
				);
				assert.equal((await me(successor)).status, 401);
				assert.equal((await me(tablet)).status, 200);
			},
		);

		await t.test(
			"a database insert failure rolls back rotation, and expiry never extends beyond 90 days",
			async () => {
				const device = await login("Expiry");
				const digest = refreshTokens.digest(device.refreshToken);
				const id = sessionId(device);
				const original = await prisma.authSession.findUniqueOrThrow({
					where: { id },
				});
				await assert.rejects(prismaSessions.rotate(digest, digest), {
					code: "P2002",
				});
				assert.deepEqual(
					await prisma.authSession.findUniqueOrThrow({
						where: { id },
					}),
					original,
				);
				assert.equal(
					(
						await prisma.refreshToken.findUniqueOrThrow({
							where: { digest },
						})
					).rotatedAt,
					null,
				);
				assert.equal(
					await prisma.refreshToken.count({
						where: { sessionId: id },
					}),
					1,
				);

				const deadline = new Date(Date.now() + 60_000);
				await prisma.authSession.update({
					where: { id },
					data: { absoluteExpiresAt: deadline },
				});
				const response = await refresh(device.refreshToken);
				assert.equal(response.status, 200);
				const next = (await response.json()) as IssuedTokens;
				const updated = await prisma.authSession.findUniqueOrThrow({
					where: { id },
				});
				assert.equal(
					updated.absoluteExpiresAt.getTime(),
					deadline.getTime(),
				);
				assert.equal(
					updated.inactiveExpiresAt.getTime(),
					deadline.getTime(),
				);
				assert.equal(
					(
						await prisma.refreshToken.findUniqueOrThrow({
							where: {
								digest: refreshTokens.digest(next.refreshToken),
							},
						})
					).expiresAt.getTime(),
					deadline.getTime(),
				);

				await prisma.authSession.update({
					where: { id },
					data: { absoluteExpiresAt: new Date(0) },
				});
				await denyRefresh(next.refreshToken);
				assert.equal((await me(next)).status, 401);

				const idle = await login("Idle");
				await prisma.refreshToken.update({
					where: { digest: refreshTokens.digest(idle.refreshToken) },
					data: { expiresAt: new Date(0) },
				});
				await denyRefresh(idle.refreshToken);
				assert.equal((await me(idle)).status, 200);
				await prisma.authSession.update({
					where: { id: sessionId(idle) },
					data: { inactiveExpiresAt: new Date(0) },
				});
				await denyRefresh(idle.refreshToken);
				assert.equal((await me(idle)).status, 401);
			},
		);

		await t.test(
			"device logout, session removal and logout-all invalidate both credentials",
			async () => {
				const response = await refresh(tablet.refreshToken);
				assert.equal(response.status, 200);
				const currentTablet = (await response.json()) as IssuedTokens;
				assert.equal(
					(
						await request("POST", "/logout", {
							refreshToken: tablet.refreshToken,
						})
					).status,
					204,
				);
				assert.equal(
					(
						await request("POST", "/logout", {
							refreshToken: tablet.refreshToken,
						})
					).status,
					204,
				);
				assert.equal((await me(tablet)).status, 401);
				await denyRefresh(tablet.refreshToken);
				assert.equal((await me(currentTablet)).status, 401);
				await denyRefresh(currentTablet.refreshToken);

				const caller = await login("Desktop");
				const removed = await login("Watch");
				const remaining = await login("Laptop");
				assert.equal(
					(
						await request(
							"DELETE",
							"/sessions/" + sessionId(removed),
							undefined,
							caller.accessToken,
						)
					).status,
					204,
				);
				assert.equal((await me(removed)).status, 401);
				await denyRefresh(removed.refreshToken);
				assert.equal(
					(
						await request(
							"POST",
							"/logout-all",
							{},
							caller.accessToken,
						)
					).status,
					204,
				);
				assert.equal(
					(
						await request(
							"POST",
							"/logout-all",
							{},
							caller.accessToken,
						)
					).status,
					401,
				);
				for (const tokens of [caller, remaining]) {
					assert.equal((await me(tokens)).status, 401);
					await denyRefresh(tokens.refreshToken);
				}
				assert.equal((await me(foreign)).status, 200);
			},
		);
		await t.test(
			"refresh and logout requests are independently rate limited",
			async () => {
				for (const path of ["/refresh", "/logout"]) {
					const limit = path === "/refresh" ? 60 : 30;
					let limited = false;
					for (let attempt = 0; attempt <= limit; attempt++) {
						const response = await request("POST", path, {
							refreshToken: "malformed",
						});
						if (response.status === 429) {
							assert.deepEqual(await response.json(), {
								message: "Too many authentication requests",
							});
							limited = true;
							break;
						}
						assert.equal(
							response.status,
							path === "/refresh" ? 401 : 400,
						);
						await response.text();
					}
					assert.equal(limited, true);
				}
			},
		);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		try {
			await prisma.user.deleteMany({
				where: { email: { in: [email, otherEmail] } },
			});
		} finally {
			await prisma.$disconnect();
		}
	}
});

test("account verification, recovery and deletion preserve security state", async (t) => {
	const { prisma } = await import("../src/lib/prisma.js");
	const { createAuthRouter } = await import("../src/routes/auth.routes.js");
	const { createAccountSecurity } =
		await import("../src/auth/account-security.js");
	const { prismaAccountSecurity } =
		await import("../src/auth/prisma-account-security.js");
	const { passwords } = await import("../src/auth/passwords.js");
	const { refreshTokens } = await import("../src/auth/refresh-tokens.js");

	const email = `${randomUUID()}@example.test`;
	const foreignEmail = `${randomUUID()}@example.test`;
	const missingEmail = `${randomUUID()}@example.test`;
	const original = "integration-only initial passphrase";
	const reset = "integration-only recovery passphrase";
	const changed = "integration-only changed passphrase";
	let rejectDelivery = true;
	let hashes = 0;
	const mail: { email: string; purpose: string; token: string }[] = [];
	const security = createAccountSecurity(
		prismaAccountSecurity,
		{
			...passwords,
			hash: (value) => {
				hashes++;
				return passwords.hash(value);
			},
		},
		refreshTokens,
		async (address, purpose, token) => {
			mail.push({ email: address, purpose, token });
			if (rejectDelivery) throw new Error("fixture delivery unavailable");
		},
	);
	const app = express();
	app.use("/auth", createAuthRouter(security));
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth`;
	const request = (
		path: string,
		body?: object,
		accessToken?: string,
		method = "POST",
	) =>
		fetch(base + path, {
			method,
			headers: {
				...(body ? { "Content-Type": "application/json" } : {}),
				...(accessToken
					? { Authorization: `Bearer ${accessToken}` }
					: {}),
			},
			body: body && JSON.stringify(body),
		});
	const login = (password: string, address = email) =>
		request("/login", { email: address, password });
	const loginTokens = async (password: string, address = email) => {
		const response = await login(password, address);
		assert.equal(response.status, 200);
		return (await response.json()) as IssuedTokens;
	};
	const me = (token: string) => request("/me", undefined, token, "GET");
	const expire = (token: string) =>
		prisma.accountActionToken.update({
			where: { digest: refreshTokens.digest(token) },
			data: { expiresAt: new Date(0) },
		});

	try {
		await t.test(
			"registration stays pending after delivery failure, and verification is single-use",
			async () => {
				const result = await request("/register", {
					email,
					password: original,
				});
				const duplicate = await request("/register", {
					email: email.toUpperCase(),
					password: changed,
				});
				assert.equal(result.status, 202);
				assert.equal(duplicate.status, 202);
				assert.deepEqual(await result.json(), await duplicate.json());
				assert.equal(mail.length, 1);
				assert.equal((await login(original)).status, 401);
				assert.equal(
					(await prisma.user.findUniqueOrThrow({ where: { email } }))
						.emailVerifiedAt,
					null,
				);
				const throttled = await request("/resend-verification", {
					email,
				});
				const unknown = await request("/resend-verification", {
					email: missingEmail,
				});
				assert.equal(throttled.status, 202);
				assert.equal(unknown.status, 202);
				assert.deepEqual(await throttled.json(), await unknown.json());
				assert.equal(mail.length, 1);
				const stale = mail[0]!.token;
				await expire(stale);
				assert.equal(
					(
						await request("/verify-email", {
							token: stale,
							password: original,
						})
					).status,
					400,
				);
				rejectDelivery = false;
				assert.equal(
					(await request("/resend-verification", { email })).status,
					202,
				);
				const token = mail[1]!.token;
				assert.equal(
					(
						await request("/verify-email", {
							token,
							password: changed,
						})
					).status,
					400,
				);
				const verify = () =>
					request("/verify-email", { token, password: original });
				assert.deepEqual(
					(await Promise.all([verify(), verify()]))
						.map(({ status }) => status)
						.sort(),
					[204, 400],
				);
				assert.equal((await verify()).status, 400);
				assert.ok(
					(await prisma.user.findUniqueOrThrow({ where: { email } }))
						.emailVerifiedAt,
				);
			},
		);

		const owner = await prisma.user.findUniqueOrThrow({ where: { email } });
		const initial = await loginTokens(original);
		const initialOther = await loginTokens(original);
		await t.test(
			"recovery responses are generic and concurrent resets revoke all sessions",
			async () => {
				const existing = await request("/forgot-password", { email });
				const missing = await request("/forgot-password", {
					email: missingEmail,
				});
				assert.equal(existing.status, 202);
				assert.equal(missing.status, 202);
				assert.deepEqual(await existing.json(), await missing.json());
				assert.equal(
					mail.filter((item) => item.purpose === "RESET_PASSWORD")
						.length,
					1,
				);
				const hashesBeforeInvalidTokens = hashes;
				const expiredToken = mail.at(-1)!.token;
				await expire(expiredToken);
				assert.equal(
					(
						await request("/reset-password", {
							token: expiredToken,
							newPassword: reset,
						})
					).status,
					400,
				);
				assert.equal(
					(await request("/forgot-password", { email })).status,
					202,
				);
				const token = mail.at(-1)!.token;
				assert.equal(
					(
						await request("/reset-password", {
							token: refreshTokens.generate().token,
							newPassword: reset,
						})
					).status,
					400,
				);
				assert.equal(
					(
						await request("/verify-email", {
							token,
							password: original,
						})
					).status,
					400,
				);

				assert.equal(hashes, hashesBeforeInvalidTokens);

				// A real database length constraint fails the password write after revocation starts.
				await assert.rejects(
					prismaAccountSecurity.resetPassword(
						refreshTokens.digest(token),
						"x".repeat(256),
					),
					{ code: "P2000" },
				);
				assert.equal(
					(
						await prisma.accountActionToken.findUniqueOrThrow({
							where: { digest: refreshTokens.digest(token) },
						})
					).consumedAt,
					null,
				);
				assert.equal((await me(initial.accessToken)).status, 200);
				assert.equal(
					(await prisma.user.findUniqueOrThrow({ where: { email } }))
						.passwordHash,
					owner.passwordHash,
				);

				const complete = () =>
					request("/reset-password", { token, newPassword: reset });
				assert.deepEqual(
					(await Promise.all([complete(), complete()]))
						.map(({ status }) => status)
						.sort(),
					[204, 400],
				);
				assert.equal((await complete()).status, 400);
				assert.equal((await login(original)).status, 401);
				for (const tokens of [initial, initialOther]) {
					assert.equal((await me(tokens.accessToken)).status, 401);
					assert.equal(
						(
							await request("/refresh", {
								refreshToken: tokens.refreshToken,
							})
						).status,
						401,
					);
				}
			},
		);

		await t.test(
			"password changes and deletion recheck credentials and preserve other accounts",
			async () => {
				const first = await loginTokens(reset);
				const second = await loginTokens(reset);
				const passwordHash = await passwords.hash(original);
				const foreign = await prisma.user.create({
					data: {
						email: foreignEmail,
						passwordHash,
						emailVerifiedAt: new Date(),
					},
				});
				const foreignTokens = await loginTokens(original, foreignEmail);
				const change = (currentPassword: string, newPassword: string) =>
					request(
						"/change-password",
						{ currentPassword, newPassword },
						first.accessToken,
					);
				assert.equal((await change(original, changed)).status, 401);
				assert.equal((await change(reset, reset)).status, 400);
				assert.equal((await change(reset, changed)).status, 204);
				assert.equal((await change(reset, changed)).status, 401);
				for (const tokens of [first, second]) {
					assert.equal((await me(tokens.accessToken)).status, 401);
					assert.equal(
						(
							await request("/refresh", {
								refreshToken: tokens.refreshToken,
							})
						).status,
						401,
					);
				}

				const current = await loginTokens(changed);
				await prisma.user.update({
					where: { id: foreign.id },
					data: { disabledAt: new Date() },
				});
				assert.equal(
					(
						await request(
							"/change-password",
							{ currentPassword: original, newPassword: changed },
							foreignTokens.accessToken,
						)
					).status,
					401,
				);
				assert.equal(
					(
						await request(
							"/account",
							{ password: original },
							foreignTokens.accessToken,
							"DELETE",
						)
					).status,
					401,
				);
				await prisma.user.update({
					where: { id: foreign.id },
					data: { disabledAt: null },
				});
				const journey = await prisma.journey.create({
					data: {
						userId: owner.id,
						name: "Fixture",
						startedAt: new Date(),
						points: {
							create: {
								latitude: 1,
								longitude: 2,
								recordedAt: new Date(),
							},
						},
					},
				});
				assert.equal(
					(
						await request(
							"/account",
							{ password: changed },
							foreignTokens.accessToken,
							"DELETE",
						)
					).status,
					401,
				);
				assert.equal(
					(
						await request(
							"/account",
							{ password: changed, userId: foreign.id },
							current.accessToken,
							"DELETE",
						)
					).status,
					400,
				);
				assert.equal(
					(
						await request(
							"/account",
							{ password: changed },
							current.accessToken,
							"DELETE",
						)
					).status,
					204,
				);
				assert.equal(
					(
						await request(
							"/account",
							{ password: changed },
							current.accessToken,
							"DELETE",
						)
					).status,
					401,
				);
				assert.equal((await me(current.accessToken)).status, 401);
				assert.equal(
					(
						await request("/refresh", {
							refreshToken: current.refreshToken,
						})
					).status,
					401,
				);
				assert.equal(
					await prisma.accountActionToken.count({
						where: { userId: owner.id },
					}),
					0,
				);
				assert.equal(
					await prisma.authSession.count({
						where: { userId: owner.id },
					}),
					0,
				);
				assert.equal(
					await prisma.refreshToken.count({
						where: {
							digest: refreshTokens.digest(current.refreshToken),
						},
					}),
					0,
				);
				assert.equal(
					await prisma.journey.count({ where: { id: journey.id } }),
					0,
				);
				assert.equal(
					await prisma.journeyPoint.count({
						where: { journeyId: journey.id },
					}),
					0,
				);
				assert.equal((await me(foreignTokens.accessToken)).status, 200);
			},
		);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		try {
			await prisma.user.deleteMany({
				where: { email: { in: [email, foreignEmail] } },
			});
		} finally {
			await prisma.$disconnect();
		}
	}
});

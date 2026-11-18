import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import test from "node:test";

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

test("A fresh password-authenticated MySQL connection preserves journey data and constraints", async () => {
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
	const restartCompose = process.env.MYSQL_TEST_RESTART_COMPOSE === "1";
	if (restartCompose) {
		restartComposeDatabase(url);
		process.env.MYSQL_TLS_CA_FILE = "";
	}
	process.env.DATABASE_URL = testUrl;

	const { prisma } = await import("../src/lib/prisma.js");
	const email = `${randomUUID()}@example.test`;
	const otherEmail = `${randomUUID()}@example.test`;

	try {
		if (restartCompose) {
			const [server] = await prisma.$queryRaw<
				{ version: string }[]
			>`SELECT VERSION() AS version`;
			assert.match(
				server?.version ?? "",
				/^8\.4\./,
				"Expected MySQL 8.4",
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
	process.env.JWT_ISSUER = "track-me-integration";
	process.env.JWT_AUDIENCE = "track-me-integration-api";
	process.env.JWT_ACTIVE_KEY_ID = "test-key";
	process.env.JWT_KEYS = JSON.stringify({
		"test-key": randomBytes(32).toString("base64"),
	});
	process.env.AUTH_TRUST_PROXY = "false";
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
				tokenType: string;
				expiresIn: number;
			};
			assert.equal(data.tokenType, "Bearer");
			assert.equal(data.expiresIn, 900);
			return data.accessToken;
		};
		const ownerToken = await getToken(ownerEmail.toUpperCase());
		const otherToken = await getToken(otherEmail);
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

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
	process.env.SUPABASE_URL = "http://127.0.0.1:1";
	process.env.SUPABASE_PUBLISHABLE_KEY = "test-placeholder";

	const { prisma } = await import("../src/lib/prisma.js");
	const authUserId = randomUUID();
	const otherAuthUserId = randomUUID();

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
			where: { authUserId },
			create: { authUserId },
			update: {},
		});
		await assert.rejects(prisma.user.create({ data: { authUserId } }), {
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
			where: { id: journey.id, user: { authUserId } },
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
					user: { authUserId: otherAuthUserId },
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
			await prisma.user.deleteMany({ where: { authUserId } });
		} finally {
			await prisma.$disconnect();
		}
	}
});

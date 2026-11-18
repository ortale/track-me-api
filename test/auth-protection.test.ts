import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import {
	authClientIp,
	createBoundedRateStore,
} from "../src/auth/rate-limit.js";
import { requestErrorHandler } from "../src/middleware/request-error.middleware.js";

test("auth trusts only a single IP forwarded by the configured loopback proxy", () => {
	assert.equal(authClientIp(false, "127.0.0.1", "203.0.113.2"), "127.0.0.1");
	assert.equal(
		authClientIp(true, "198.51.100.3", "203.0.113.2"),
		"198.51.100.3",
	);
	assert.equal(
		authClientIp(true, "::ffff:127.0.0.1", "203.0.113.2"),
		"203.0.113.2",
	);
	assert.equal(authClientIp(true, "::1", "2001:db8::1"), "2001:db8::1");
	assert.equal(authClientIp(true, "::1", "203.0.113.2, 198.51.100.3"), "::1");
	assert.equal(authClientIp(true, "::1", "bad-address"), "::1");
});

test("rate store caps new counters without evicting existing quotas", async () => {
	let now = 100;
	const store = createBoundedRateStore(1000, 2, () => now);
	assert.equal((await store.increment("first"))?.totalHits, 1);
	assert.equal((await store.increment("second"))?.totalHits, 1);
	assert.equal(
		(await store.increment("overflow"))?.totalHits,
		Number.MAX_SAFE_INTEGER,
	);
	assert.equal((await store.increment("first"))?.totalHits, 2);
	now = 1100;
	assert.equal((await store.increment("overflow"))?.totalHits, 1);
	assert.equal((await store.increment("first"))?.totalHits, 1);
});

test("malformed requests receive a generic result and do not log credentials", async (t) => {
	const sentinel = "private-credential-test-marker";
	const log = t.mock.method(console, "error", () => {});
	const app = express();
	app.use(express.json());
	app.post("/protected", (_req, res) => res.sendStatus(204));
	app.use(requestErrorHandler);
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const response = await fetch(
			`http://127.0.0.1:${(server.address() as AddressInfo).port}/protected`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${sentinel}`,
				},
				body: `{"password":"${sentinel}`,
			},
		);
		assert.equal(response.status, 400);
		assert.deepEqual(await response.json(), { message: "Invalid request" });
		assert.equal(log.mock.callCount(), 0);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("invalid signing material stays out of startup errors", () => {
	const sentinel = "private-signing-material-test-marker";
	const result = spawnSync(
		process.execPath,
		["--import", "tsx", "-e", 'require("./src/auth/index.ts")'],
		{
			encoding: "utf8",
			env: {
				...process.env,
				DATABASE_URL: "mysql://local@127.0.0.1/review",
				MYSQL_TLS_CA_FILE: "",
				AUTH_TRUST_PROXY: "false",
				JWT_ISSUER: "test-issuer",
				JWT_AUDIENCE: "test-audience",
				JWT_ACTIVE_KEY_ID: "test-key",
				JWT_KEYS: JSON.stringify({ "test-key": sentinel }),
			},
		},
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /JWT_KEYS must be a JSON object/);
	assert.ok(!(result.stderr + result.stdout).includes(sentinel));
});

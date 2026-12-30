import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import express from "express";
import cors from "cors";
import { networkPolicy, validateProduction } from "../src/config/network.js";
import { protectApi } from "../src/middleware/edge.js";
import { authClientIp } from "../src/auth/rate-limit.js";
import { healthRoutes } from "../src/routes/health.routes.js";
import { journeyError } from "../src/lib/journey-log.js";
import { Prisma } from "../src/generated/prisma/client.js";

const settings = {
	NODE_ENV: "production",
	AUTH_TRUST_PROXY: "true",
	CORS_ORIGIN: "https://devortale.co.uk",
};
const forwarded = {
	"x-forwarded-for": "203.0.113.4",
	"x-forwarded-proto": "https",
};
async function serve(
	app: express.Express,
	check: (url: string) => Promise<void>,
) {
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const a = server.address();
		assert.ok(a && typeof a !== "string");
		await check("http://127.0.0.1:" + a.port + "/api");
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

test("production rejects unsafe origins, public binds and missing proxy trust", () => {
	for (const key of ["CORS_ORIGIN", "CONTACT_CORS_ORIGINS"])
		for (const value of [
			"*",
			"https://*.example.org",
			"http://example.org",
			"https://example.org/path",
			"https://user@example.org",
			"",
		])
			assert.throws(() => networkPolicy({ ...settings, [key]: value }));
	for (const bad of [
		{ CORS_ORIGIN: undefined },
		{ AUTH_TRUST_PROXY: "false" },
		{ API_BIND_ADDRESS: "0.0.0.0" },
		{ TRUSTED_PROXY_IP: "8.8.8.8" },
		{ API_BIND_ADDRESS: "172.19.0.4" },
	])
		assert.throws(() => networkPolicy({ ...settings, ...bad }));
	assert.equal(networkPolicy({}).bind, "127.0.0.1");
	assert.throws(() =>
		networkPolicy({
			AUTH_TRUST_PROXY: "true",
			API_BIND_ADDRESS: "172.19.0.4",
			TRUSTED_PROXY_IP: "172.19.0.3",
		}),
	);
});

test("private Compose peer alone can forward a single client to auth", () => {
	const n = networkPolicy({
		...settings,
		API_BIND_ADDRESS: "172.19.0.4",
		TRUSTED_PROXY_IP: "172.19.0.3",
	});
	assert.equal(n.bind, "172.19.0.4");
	assert.equal(
		authClientIp(true, n.proxy, "203.0.113.5", n.proxy),
		"203.0.113.5",
	);
	for (const other of ["127.0.0.1", "172.19.0.5"])
		assert.equal(authClientIp(true, other, "203.0.113.5", n.proxy), other);
});

test("production database rejects privileged, malformed, insecure and debug configuration without leaking inputs", () => {
	const value = {
		...settings,
		DATABASE_URL: "mysql://app:sentinel@mysql/trackme",
	};
	validateProduction(value);
	for (const bad of [
		{ DATABASE_URL: "mysql://root:sentinel@mysql/db" },
		{ DATABASE_URL: "mysql://app@mysql/db" },
		{ DATABASE_URL: "mysql://app:sentinel@localhost/db" },
		{ DATABASE_URL: "mysql://bad%ZZ:sentinel@mysql/db" },
		{
			DATABASE_URL:
				value.DATABASE_URL + "?sslaccept=accept_invalid_certs",
		},
		{ DEBUG: "*" },
		{ RESEND_DEBUG: "true" },
		{ NODE_TLS_REJECT_UNAUTHORIZED: "0" },
	])
		assert.throws(
			() => validateProduction({ ...value, ...bad }),
			/^Error: Invalid production database or diagnostic configuration$/,
		);
});

test("startup rejects missing active JWT key without logging key material", () => {
	const key = randomBytes(32).toString("base64");
	const result = spawnSync(
		process.execPath,
		["--import", "tsx", "-e", 'require("./src/auth/index.ts")'],
		{
			encoding: "utf8",
			env: {
				...process.env,
				...settings,
				DOTENV_CONFIG_PATH: "/dev/null",
				DATABASE_URL: "mysql://app:sentinel@mysql/db",
				JWT_ISSUER: "trackme",
				JWT_AUDIENCE: "api",
				JWT_ACTIVE_KEY_ID: "missing",
				JWT_KEYS: JSON.stringify({ prior: key }),
			},
		},
	);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /active JWT key ID/);
	for (const text of [key, "sentinel"])
		assert.ok(!(result.stdout + result.stderr).includes(text));
});

test("journey diagnostics retain only known error classification", (t) => {
	const log = t.mock.method(console, "error", () => {});
	for (const code of ["P2002", "private-marker"]) {
		journeyError(
			"Create journey",
			new Prisma.PrismaClientKnownRequestError("private-marker", {
				code,
				clientVersion: "private-marker",
				meta: { value: "private-marker" },
			}),
		);
	}
	journeyError("Create journey", new Error("private-marker"));
	const output = JSON.stringify(log.mock.calls.map((c) => c.arguments));
	assert.match(output, /P2002/);
	assert.match(output, /unexpected/);
	assert.doesNotMatch(output, /private-marker/);
});

function api(proxy = "127.0.0.1") {
	const app = express();
	const policy = networkPolicy({ ...settings, TRUSTED_PROXY_IP: proxy });
	protectApi(app, policy);
	app.use(cors({ origin: policy.apiOrigins }));
	app.get("/api", (req, res) => {
		res.send(req.ip);
	});
	return app;
}

test("direct HTTP clients cannot impersonate a configured private proxy", async () => {
	await serve(api("172.19.0.3"), async (url) => {
		assert.equal((await fetch(url, { headers: forwarded })).status, 403);
	});
});

test("HTTPS forwarding, browser allowlist and native clients", async () => {
	await serve(api(), async (url) => {
		for (const headers of [
			{},
			{ ...forwarded, "x-forwarded-for": "1.2.3.4, 1.2.3.5" },
			{ ...forwarded, "x-forwarded-proto": "http" },
		])
			assert.equal((await fetch(url, { headers })).status, 403);
		for (const origin of ["https://example.org", settings.CORS_ORIGIN]) {
			const response = await fetch(url, {
				headers: { ...forwarded, origin },
			});
			assert.equal(
				response.headers.get("access-control-allow-origin"),
				origin === settings.CORS_ORIGIN ? origin : null,
			);
		}
		assert.equal(
			await (await fetch(url, { headers: forwarded })).text(),
			forwarded["x-forwarded-for"],
		);
	});
});

test("API quota blocks excess requests without sharing another client quota", async () => {
	await serve(api(), async (url) => {
		for (let i = 0; i <= 300; i++) {
			const response = await fetch(url, { headers: forwarded });
			assert.equal(response.status, i === 300 ? 429 : 200);
			await response.text();
		}
		assert.equal(
			(
				await fetch(url, {
					headers: { ...forwarded, "x-forwarded-for": "203.0.113.7" },
				})
			).status,
			200,
		);
	});
});

test("liveness independent of database, readiness fails safely and recovers", async () => {
	const app = express();
	let calls = 0;
	app.use(
		"/api",
		healthRoutes(async () => {
			if (++calls === 1) throw new Error("private-marker");
		}),
	);
	await serve(app, async (url) => {
		assert.equal((await fetch(url)).status, 200);
		assert.equal(calls, 0);
		const bad = await fetch(url + "/ready");
		assert.equal(bad.status, 503);
		assert.deepEqual(await bad.json(), { status: "unavailable" });
		assert.equal((await fetch(url + "/ready")).status, 200);
	});
});

test("slow readiness probe is bounded and shared until settlement", async () => {
	const app = express();
	let calls = 0;
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	app.use(
		"/api",
		healthRoutes(() => {
			calls++;
			return pending;
		}, 15),
	);
	await serve(app, async (url) => {
		for (let i = 0; i < 2; i++)
			assert.equal((await fetch(url + "/ready")).status, 503);
		assert.equal(calls, 1);
		release();
		assert.equal((await fetch(url + "/ready")).status, 200);
	});
});

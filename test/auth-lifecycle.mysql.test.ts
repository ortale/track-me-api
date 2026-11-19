import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

interface Tokens {
	accessToken: string;
	refreshToken: string;
}

async function availablePort() {
	const reservation = createServer().listen(0, "127.0.0.1");
	await once(reservation, "listening");
	const { port } = reservation.address() as AddressInfo;
	await new Promise<void>((done, reject) => {
		reservation.close((error) => (error ? reject(error) : done()));
	});
	return port;
}

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>) {
	const deadline = Date.now() + 5_000;
	do {
		const value = await read();
		if (value !== undefined) return value;
		await delay(25);
	} while (Date.now() < deadline);
	throw new Error("Timed out waiting for the authentication fixture");
}

test(
	"the running API completes the account and device lifecycle",
	{ timeout: 30_000 },
	async () => {
		const testUrl = process.env.MYSQL_TEST_DATABASE_URL;
		assert.ok(testUrl, "Provide MYSQL_TEST_DATABASE_URL");
		const database = new URL(testUrl);
		assert.ok(
			database.protocol === "mysql:" &&
				["127.0.0.1", "localhost", "[::1]"].includes(
					database.hostname,
				) &&
				database.pathname.endsWith("_test") &&
				database.username &&
				database.password &&
				!database.search,
			"Use a password-protected, disposable MySQL database on loopback",
		);
		process.env.DATABASE_URL = testUrl;
		const { prisma } = await import("../src/lib/prisma.js");
		const port = await availablePort();
		const signingKey = randomBytes(32).toString("base64");
		const mailKey = randomUUID();
		const child = fork(resolve("test/fixtures/auth-lifecycle.cjs"), [], {
			execArgv: ["--import", "tsx"],
			env: {
				...process.env,
				PORT: String(port),
				AUTH_TRUST_PROXY: "true",
				JWT_ISSUER: "track-me-lifecycle",
				JWT_AUDIENCE: "track-me-lifecycle-api",
				JWT_ACTIVE_KEY_ID: "test-key",
				JWT_KEYS: JSON.stringify({ "test-key": signingKey }),
				RESEND_API_KEY: mailKey,
				RESEND_DEBUG: "false",
				AUTH_EMAIL_FROM: "sender@example.test",
				AUTH_VERIFY_EMAIL_URL: "https://app.example.test/verify",
				AUTH_RESET_PASSWORD_URL: "https://app.example.test/reset",
			},
			silent: true,
		});
		const closed = once(child, "close");
		let output = "";
		child.stdout?.on("data", (chunk) => {
			output += chunk.toString();
		});
		child.stderr?.on("data", (chunk) => {
			output += chunk.toString();
		});
		const messages: { recipient: string; text: string }[] = [];
		child.on("message", (message: (typeof messages)[number]) =>
			messages.push(message),
		);
		const base = `http://127.0.0.1:${port}/api/v1`;
		const email = `${randomUUID()}@example.test`;
		const foreignEmail = `${randomUUID()}@example.test`;
		const password = randomUUID();
		const resetPassword = randomUUID();
		const changedPassword = randomUUID();
		const credentials = [
			password,
			resetPassword,
			changedPassword,
			signingKey,
			mailKey,
			decodeURIComponent(database.password),
		];

		const call = async (
			status: number,
			method: string,
			path: string,
			body?: object,
			accessToken?: string,
		) => {
			const response = await fetch(base + path, {
				method,
				headers: {
					...(body ? { "Content-Type": "application/json" } : {}),
					...(accessToken
						? { Authorization: `Bearer ${accessToken}` }
						: {}),
				},
				body: body && JSON.stringify(body),
				signal: AbortSignal.timeout(4_000),
			});
			assert.equal(response.status, status, `${method} ${path}`);
			return response.status === 204 ? undefined : response.json();
		};
		const emailToken = async (recipient: string, path: string) => {
			const message = await waitFor(() =>
				messages.find(
					(item) =>
						item.recipient === recipient &&
						new URL(item.text.split("\n\n")[1]!).pathname === path,
				),
			);
			const link = new URL(message.text.split("\n\n")[1]!);
			assert.equal(link.origin, "https://app.example.test");
			assert.equal(link.search, "");
			const token = new URLSearchParams(link.hash.slice(1)).get("token");
			assert.ok(
				token && /^[A-Za-z0-9_-]{43}$/.test(token),
				"Expected an opaque email token",
			);
			credentials.push(token);
			return token;
		};
		const remember = (value: Tokens) => {
			assert.ok(
				value.accessToken && value.refreshToken,
				"Expected a credential pair",
			);
			credentials.push(value.accessToken, value.refreshToken);
			return value;
		};
		const login = async (
			address: string,
			passphrase: string,
			deviceName: string,
		) =>
			remember(
				await call(200, "POST", "/auth/login", {
					email: address,
					password: passphrase,
					deviceName,
				}),
			);
		const refresh = (status: number, tokens: Tokens) =>
			call(status, "POST", "/auth/refresh", {
				refreshToken: tokens.refreshToken,
			});
		const me = (status: number, tokens: Tokens) =>
			call(status, "GET", "/auth/me", undefined, tokens.accessToken);
		const assertRevoked = async (tokens: Tokens) => {
			await me(401, tokens);
			await refresh(401, tokens);
		};

		try {
			await waitFor(async () => {
				if (child.exitCode !== null)
					throw new Error("The API exited before becoming ready");
				try {
					const response = await fetch(base + "/health", {
						signal: AbortSignal.timeout(500),
					});
					return response.ok ? true : undefined;
				} catch {
					return undefined;
				}
			});

			const registration = await call(202, "POST", "/auth/register", {
				email,
				password,
			});
			const duplicate = await call(202, "POST", "/auth/register", {
				email: email.toUpperCase(),
				password: changedPassword,
			});
			assert.deepEqual(duplicate, registration);
			await call(401, "POST", "/auth/login", { email, password });
			await call(204, "POST", "/auth/verify-email", {
				token: await emailToken(email, "/verify"),
				password,
			});
			const phone = await login(email, password, "Phone");
			const account = (await me(200, phone)) as {
				id: string;
				email: string;
			};
			assert.equal(account.email, email);
			await call(200, "GET", "/profile", undefined, phone.accessToken);

			await call(202, "POST", "/auth/register", {
				email: foreignEmail,
				password,
			});
			await call(204, "POST", "/auth/verify-email", {
				token: await emailToken(foreignEmail, "/verify"),
				password,
			});
			const outsider = await login(
				foreignEmail,
				password,
				"Other account",
			);
			await prisma.user.update({
				where: { email: foreignEmail },
				data: { disabledAt: new Date() },
			});
			await call(401, "POST", "/auth/login", {
				email: foreignEmail,
				password,
			});
			await assertRevoked(outsider);
			await prisma.user.update({
				where: { email: foreignEmail },
				data: { disabledAt: null },
			});
			const outsiderActive = await login(
				foreignEmail,
				password,
				"Other account active",
			);

			const instant = new Date().toISOString();
			const point = { latitude: 1, longitude: 2, recordedAt: instant };
			const journey = (await call(
				201,
				"POST",
				"/journeys",
				{ name: "Lifecycle", startedAt: instant },
				phone.accessToken,
			)) as { id: string };
			const path = "/journeys/" + journey.id;
			await call(201, "POST", path + "/points", point, phone.accessToken);
			assert.deepEqual(
				await call(
					200,
					"GET",
					"/journeys",
					undefined,
					outsiderActive.accessToken,
				),
				[],
			);
			for (const [method, suffix, body] of [
				["GET", "", undefined],
				["PUT", "", { name: "Forbidden" }],
				["DELETE", "", undefined],
				["GET", "/points", undefined],
				["POST", "/points", point],
				["POST", "/points/bulk", { points: [point] }],
				["DELETE", "/points", undefined],
			] as const) {
				await call(
					404,
					method,
					path + suffix,
					body,
					outsiderActive.accessToken,
				);
			}

			const rotated = remember(await refresh(200, phone));
			assert.ok(
				phone.refreshToken !== rotated.refreshToken,
				"Refresh must replace the token",
			);
			await me(200, rotated);
			const tablet = await login(email, password, "Tablet");
			await refresh(401, phone);
			await assertRevoked(rotated);
			await me(200, tablet);
			const replacement = await login(email, password, "Replacement");
			const devices = (await call(
				200,
				"GET",
				"/auth/sessions",
				undefined,
				tablet.accessToken,
			)) as { id: string; deviceName: string }[];
			assert.equal(devices.length, 2);
			const replacementId = devices.find(
				({ deviceName }) => deviceName === "Replacement",
			)?.id;
			assert.ok(replacementId);
			await call(
				204,
				"DELETE",
				"/auth/sessions/" + replacementId,
				undefined,
				tablet.accessToken,
			);
			await assertRevoked(replacement);
			await me(200, tablet);

			const backup = await login(email, password, "Backup");
			const recover = await call(202, "POST", "/auth/forgot-password", {
				email,
			});
			assert.deepEqual(
				await call(202, "POST", "/auth/forgot-password", {
					email: `${randomUUID()}@example.test`,
				}),
				recover,
			);
			await call(204, "POST", "/auth/reset-password", {
				token: await emailToken(email, "/reset"),
				newPassword: resetPassword,
			});
			await assertRevoked(tablet);
			await assertRevoked(backup);
			await call(401, "POST", "/auth/login", { email, password });
			const afterReset = await login(email, resetPassword, "After reset");
			await call(
				204,
				"POST",
				"/auth/change-password",
				{
					currentPassword: resetPassword,
					newPassword: changedPassword,
				},
				afterReset.accessToken,
			);
			await assertRevoked(afterReset);
			const final = await login(email, changedPassword, "Final device");
			const sessions = await prisma.authSession.findMany({
				where: { userId: account.id },
				select: { id: true },
			});
			assert.ok(sessions.length > 0);
			await call(
				204,
				"DELETE",
				"/auth/account",
				{ password: changedPassword },
				final.accessToken,
			);
			await assertRevoked(final);
			await me(200, outsiderActive);
			assert.equal(
				await prisma.user.count({ where: { id: account.id } }),
				0,
			);
			assert.equal(
				await prisma.authSession.count({
					where: { userId: account.id },
				}),
				0,
			);
			assert.equal(
				await prisma.refreshToken.count({
					where: { sessionId: { in: sessions.map(({ id }) => id) } },
				}),
				0,
			);
			assert.equal(
				await prisma.accountActionToken.count({
					where: { userId: account.id },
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
		} finally {
			child.kill("SIGTERM");
			const force = setTimeout(
				() => child.kill("SIGKILL"),
				5_000,
			).unref();
			try {
				const [exitCode] = await closed;
				assert.equal(
					exitCode,
					0,
					"Expected the API to shut down cleanly",
				);
				assert.ok(
					credentials.every((value) => !output.includes(value)),
					"API logs contained a credential",
				);
			} finally {
				clearTimeout(force);
				try {
					await prisma.user.deleteMany({
						where: { email: { in: [email, foreignEmail] } },
					});
				} finally {
					await prisma.$disconnect();
				}
			}
		}
	},
);

import assert from "node:assert/strict";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { createContactRouter } from "../src/routes/contact.routes";
import type { ContactEmailMessage } from "../src/services/contact-email.service";

const validMessage = {
	name: "Ada Lovelace",
	email: "ada@example.com",
	subject: "Portfolio enquiry",
	message: "Hello from the test suite.",
};

async function withContactServer<T>(
	sendEmail: (message: ContactEmailMessage) => Promise<void>,
	callback: (url: string) => Promise<T>,
): Promise<T> {
	const app = express();
	app.set("trust proxy", 1);
	app.use(express.json({ limit: "16kb" }));
	app.use("/api/v1/contact", createContactRouter(sendEmail));
	const server = app.listen(0);
	await once(server, "listening");
	const address = server.address() as AddressInfo;

	try {
		return await callback(`http://127.0.0.1:${address.port}/api/v1/contact`);
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	}
}

async function submit(url: string, body: unknown, ip: string) {
	return fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-forwarded-for": ip,
		},
		body: JSON.stringify(body),
	});
}

test("valid contact submissions are trimmed and sent", async () => {
	const sent: ContactEmailMessage[] = [];
	await withContactServer(async (message) => void sent.push(message), async (url) => {
		const response = await submit(
			url,
			{ ...validMessage, name: "  Ada Lovelace  ", message: "  Hello.  " },
			"198.51.100.11",
		);
		assert.equal(response.status, 201);
		assert.equal(sent.length, 1);
		assert.equal(sent[0]?.name, "Ada Lovelace");
		assert.equal(sent[0]?.message, "Hello.");
	});
});

test("missing required fields are rejected", async () => {
	let sentCount = 0;
	await withContactServer(async () => void (sentCount += 1), async (url) => {
		const response = await submit(
			url,
			{ name: validMessage.name, email: validMessage.email, subject: validMessage.subject },
			"198.51.100.12",
		);
		assert.equal(response.status, 400);
		assert.equal(sentCount, 0);
	});
});

test("invalid email addresses are rejected", async () => {
	let sentCount = 0;
	await withContactServer(async () => void (sentCount += 1), async (url) => {
		const response = await submit(
			url,
			{ ...validMessage, email: "not-an-email" },
			"198.51.100.13",
		);
		assert.equal(response.status, 400);
		assert.equal(sentCount, 0);
	});
});

test("excessively long fields and header-injection subjects are rejected", async () => {
	let sentCount = 0;
	await withContactServer(async () => void (sentCount += 1), async (url) => {
		const longResponse = await submit(
			url,
			{ ...validMessage, message: "x".repeat(5001) },
			"198.51.100.14",
		);
		const injectionResponse = await submit(
			url,
			{ ...validMessage, subject: "hello\r\nBcc: attacker@example.com" },
			"198.51.100.15",
		);
		assert.equal(longResponse.status, 400);
		assert.equal(injectionResponse.status, 400);
		assert.equal(sentCount, 0);
	});
});

test("honeypot submissions are acknowledged without sending email", async () => {
	let sentCount = 0;
	await withContactServer(async () => void (sentCount += 1), async (url) => {
		const response = await submit(
			url,
			{ ...validMessage, website: "spam.example" },
			"198.51.100.16",
		);
		assert.equal(response.status, 202);
		assert.equal(sentCount, 0);
	});
});

test("submissions are rate limited per client IP", async () => {
	let sentCount = 0;
	await withContactServer(async () => void (sentCount += 1), async (url) => {
		const responses = [];
		for (let index = 0; index < 6; index += 1) {
			responses.push(await submit(url, validMessage, "198.51.100.17"));
		}
		assert.deepEqual(
			responses.map((response) => response.status),
			[201, 201, 201, 201, 201, 429],
		);
		assert.ok(responses[5]?.headers.get("retry-after"));
		assert.equal(sentCount, 5);
	});
});

test("email delivery failures return a safe service-unavailable response", async () => {
	await withContactServer(
		async () => {
			throw new Error("mock Resend failure with private message data");
		},
		async (url) => {
			const response = await submit(url, validMessage, "198.51.100.18");
			const body = await response.text();
			assert.equal(response.status, 503);
			assert.equal(body.includes("private message data"), false);
		},
	);
});

import assert from "node:assert/strict";
import test from "node:test";
import { sendContactEmail } from "../src/services/contact-email.service";

const message = {
	name: "Example",
	email: "visitor@example.org",
	subject: "Hello",
	message: "<private>\nSecond line",
};

test("portfolio delivery", async (t) => {
	const previous = process.env;
	process.env = {
		...previous,
		CONTACT_RELAY: "enabled",
		CONTACT_EMAIL_TO: "owner@example.org",
		CONTACT_EMAIL_FROM: "sender@example.org",
	};
	delete process.env.RESEND_API_KEY;
	t.after(() => { process.env = previous; });

	await t.test("fixed destination, reply address, escaped content and no API key", async (child) => {
		const mock = child.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
			assert.equal(url, "http://mail:8081/emails");
			assert.equal(init.method, "POST");
			assert.equal(init.redirect, "error");
			assert.ok(init.signal);
			assert.equal(new Headers(init.headers).has("authorization"), false);
			const body = JSON.parse(String(init.body));
			assert.equal(body.reply_to, message.email);
			assert.deepEqual(body.to, ["owner@example.org"]);
			assert.match(body.html, /&lt;private&gt;<br>/);
			assert.ok(body.text.includes(message.message));
			return Response.json({ id: "receipt" });
		});
		await sendContactEmail(message);
		assert.equal(mock.mock.callCount(), 1);
	});
	for (const status of [200, 302, 429, 503]) {
		await t.test("no false success or retry for invalid receipt or status " + status, async (child) => {
			const mock = child.mock.method(globalThis, "fetch", async () =>
				Response.json({ error: "private-provider-details" }, { status }));
			await assert.rejects(sendContactEmail(message), /^Error: Contact (relay failed|delivery unconfirmed)$/);
			assert.equal(mock.mock.callCount(), 1);
		});
	}
	await t.test("unconfigured direct sender fails closed", async () => {
		delete process.env.CONTACT_RELAY;
		await assert.rejects(sendContactEmail(message), /not configured/);
	});
});

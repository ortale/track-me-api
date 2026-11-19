import assert from "node:assert/strict";
import test from "node:test";

test("account mail sends tokens only in trusted link fragments and blocks SDK debugging", async (t) => {
	Object.assign(process.env, {
		DATABASE_URL: "mysql://local@127.0.0.1/review",
		RESEND_API_KEY: "fixture-only",
		RESEND_BASE_URL: "https://unexpected.example.test",
		RESEND_DEBUG: "false",
		AUTH_EMAIL_FROM: "sender@example.test",
		AUTH_VERIFY_EMAIL_URL: "https://app.example.test/verify",
		AUTH_RESET_PASSWORD_URL: "https://app.example.test/reset",
	});
	const { sendAccountEmail } =
		await import("../src/services/account-email.service.js");
	const messages: { to: string; subject: string; text: string }[] = [];
	const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
		assert.equal(url, "https://api.resend.com/emails");
		assert.ok(options?.signal instanceof AbortSignal);
		messages.push(JSON.parse(String(options.body)));
		return Response.json({ id: "fixture" });
	});

	for (const purpose of ["VERIFY_EMAIL", "RESET_PASSWORD"] as const) {
		await sendAccountEmail(
			"account@example.test",
			purpose,
			"fixture-token",
		);
	}
	for (const [index, message] of messages.entries()) {
		assert.equal(message.to, "account@example.test");
		const link = new URL(message.text.split("\n\n")[1]!);
		assert.equal(link.origin, "https://app.example.test");
		assert.equal(link.pathname, index === 0 ? "/verify" : "/reset");
		assert.equal(link.search, "");
		assert.equal(link.hash, "#token=fixture-token");
	}

	process.env.RESEND_DEBUG = "true";
	await assert.rejects(
		sendAccountEmail(
			"account@example.test",
			"VERIFY_EMAIL",
			"fixture-token",
		),
		{
			message: "Account email delivery unavailable",
		},
	);
	assert.equal(fetch.mock.callCount(), 2);
});

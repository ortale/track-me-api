// Keep the production app, Resend SDK, and request construction in the test.
globalThis.fetch = async (url, options) => {
	if (url !== "https://api.resend.com/emails" || options?.method !== "POST") {
		throw new Error(
			"Unexpected outbound HTTP request in auth integration test",
		);
	}
	const email = JSON.parse(options.body);
	process.send({ recipient: email.to, text: email.text });
	return Response.json({ id: "fixture-email" });
};

require("../../src/app.ts");

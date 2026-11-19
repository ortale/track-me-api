import { Resend } from "resend";
import { z } from "zod";
import { env } from "../config/env.js";
import type { AccountEmailSender } from "../auth/account-security.js";

const link = z.url().refine((value) => {
	const url = new URL(value);
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	return (
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		(url.protocol === "https:" || (loopback && url.protocol === "http:"))
	);
});

const config = z
	.object({
		AUTH_EMAIL_FROM: z.email(),
		AUTH_VERIFY_EMAIL_URL: link,
		AUTH_RESET_PASSWORD_URL: link,
	})
	.safeParse({
		AUTH_EMAIL_FROM: process.env.AUTH_EMAIL_FROM,
		AUTH_VERIFY_EMAIL_URL: process.env.AUTH_VERIFY_EMAIL_URL,
		AUTH_RESET_PASSWORD_URL: process.env.AUTH_RESET_PASSWORD_URL,
	});

let inFlight = 0;

export const sendAccountEmail: AccountEmailSender = async (
	email,
	purpose,
	token,
) => {
	if (!config.success || !env.RESEND_API_KEY?.trim()) return;
	// SDK debug output includes provider errors, which may contain request data.
	if (process.env.RESEND_DEBUG === "true" || inFlight >= 8) {
		throw new Error("Account email delivery unavailable");
	}
	const verify = purpose === "VERIFY_EMAIL";
	const url = new URL(
		verify
			? config.data.AUTH_VERIFY_EMAIL_URL
			: config.data.AUTH_RESET_PASSWORD_URL,
	);
	url.hash = new URLSearchParams({ token }).toString();
	const subject = verify
		? "Verify your Track Me email"
		: "Reset your Track Me password";
	inFlight++;
	try {
		const resend = new Resend(env.RESEND_API_KEY.trim(), {
			baseUrl: "https://api.resend.com",
		});
		const { error } = await resend.emails.send(
			{
				from: `Track Me <${config.data.AUTH_EMAIL_FROM}>`,
				to: email,
				subject,
				text: `${subject}\n\n${url.href}\n\nThis link expires in ${verify ? "24 hours" : "30 minutes"}. If you did not request this, you can ignore this message.`,
			},
			{ signal: AbortSignal.timeout(10_000) },
		);
		if (error) throw new Error("Account email delivery failed");
	} finally {
		inFlight--;
	}
};

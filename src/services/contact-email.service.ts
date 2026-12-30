import { Resend } from "resend";

export interface ContactEmailMessage {
	name: string;
	email: string;
	subject: string;
	message: string;
}

export type ContactEmailSender = (
	message: ContactEmailMessage,
) => Promise<void>;

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (character) => {
		const entities: Record<string, string> = {
			"&": "&amp;",
			"<": "&lt;",
			">": "&gt;",
			'"': "&quot;",
			"'": "&#39;",
		};
		return entities[character] ?? character;
	});
}

export async function sendContactEmail(
	message: ContactEmailMessage,
): Promise<void> {
	const apiKey = process.env.RESEND_API_KEY?.trim();
	const relay = process.env.CONTACT_RELAY === "enabled";
	if (!relay && !apiKey) throw new Error("Resend is not configured");

	const recipient = process.env.CONTACT_EMAIL_TO?.trim() || "ortale22@gmail.com";
	const senderAddress =
		process.env.CONTACT_EMAIL_FROM?.trim() || "website@mail.devortale.co.uk";
	const escapedMessage = escapeHtml(message.message).replace(/\r\n|\r|\n/g, "<br>");
	const escapedName = escapeHtml(message.name);
	const escapedEmail = escapeHtml(message.email);
	const escapedSubject = escapeHtml(message.subject);
	const plainText = [
		"New message from the Dev Ortale portfolio website",
		"",
		`Name: ${message.name}`,
		`Email: ${message.email}`,
		`Subject: ${message.subject}`,
		"",
		"Message:",
		message.message,
	].join("\n");
	const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f4f7fc;color:#182333;font-family:Arial,sans-serif;line-height:1.6">
    <main style="max-width:640px;margin:0 auto;padding:28px;background:#ffffff;border:1px solid #dce3ec;border-radius:8px">
      <p style="margin:0 0 20px;color:#287fe5;font-size:12px;font-weight:bold;letter-spacing:1px;text-transform:uppercase">Dev Ortale portfolio contact</p>
      <h1 style="margin:0 0 20px;font-size:22px">${escapedSubject}</h1>
      <dl style="margin:0 0 24px">
        <dt style="font-weight:bold">Name</dt><dd style="margin:0 0 12px">${escapedName}</dd>
        <dt style="font-weight:bold">Email</dt><dd style="margin:0 0 12px">${escapedEmail}</dd>
        <dt style="font-weight:bold">Subject</dt><dd style="margin:0 0 12px">${escapedSubject}</dd>
      </dl>
      <h2 style="margin:0 0 8px;font-size:16px">Message</h2>
      <p style="margin:0;white-space:normal">${escapedMessage}</p>
    </main>
  </body>
</html>`;

	const payload = {
		from: `Website Contact <${senderAddress}>`,
		to: [recipient],
		replyTo: message.email,
		subject: `Dev Ortale portfolio: ${message.subject}`,
		html,
		text: plainText,
	};

	if (relay) {
		const { replyTo, ...fields } = payload;
		const result = await fetch("http://mail:8081/emails", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...fields, reply_to: replyTo }),
			redirect: "error",
			signal: AbortSignal.timeout(6500),
		});
		if (!result.ok) {
			await result.body?.cancel();
			throw new Error("Contact relay failed");
		}
		const receipt = (await result.json()) as { id?: unknown };
		if (typeof receipt?.id !== "string" || !receipt.id.trim())
			throw new Error("Contact delivery unconfirmed");
		return;
	}
	const { error } = await new Resend(apiKey).emails.send(payload);
	if (error) throw new Error(`Resend delivery failed (${error.name})`);
}

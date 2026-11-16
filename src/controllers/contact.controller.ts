import type { Request, Response } from "express";
import { z } from "zod";
import type { ContactEmailMessage, ContactEmailSender } from "../services/contact-email.service";
import { sendContactEmail } from "../services/contact-email.service";

const containsHeaderBreak = (value: string) => /[\r\n\0]/.test(value);

export const contactMessageSchema = z
	.object({
		name: z
			.string()
			.trim()
			.min(1, "Name is required")
			.max(100, "Name must be 100 characters or fewer")
			.refine((value) => !containsHeaderBreak(value), "Name is invalid"),
		email: z
			.string()
			.trim()
			.min(1, "Email is required")
			.max(254, "Email must be 254 characters or fewer")
			.email("Enter a valid email address")
			.refine((value) => !containsHeaderBreak(value), "Email is invalid"),
		subject: z
			.string()
			.trim()
			.min(1, "Subject is required")
			.max(150, "Subject must be 150 characters or fewer")
			.refine((value) => !containsHeaderBreak(value), "Subject is invalid"),
		message: z
			.string()
			.trim()
			.min(1, "Message is required")
			.max(5000, "Message must be 5,000 characters or fewer"),
	})
	.strict();

export function createContactHandler(
	sendEmail: ContactEmailSender = sendContactEmail,
) {
	return async function submitContactMessage(req: Request, res: Response) {
		const body =
			req.body && typeof req.body === "object" && !Array.isArray(req.body)
				? (req.body as Record<string, unknown>)
				: {};
		const honeypot = body.website;

		if (
			(typeof honeypot === "string" && honeypot.trim().length > 0) ||
			(typeof honeypot !== "string" && honeypot !== undefined && honeypot !== null)
		) {
			return res.status(202).json({
				message: "If the message is eligible, it has been received.",
			});
		}

		const validation = contactMessageSchema.safeParse({
			name: body.name,
			email: body.email,
			subject: body.subject,
			message: body.message,
		});

		if (!validation.success) {
			return res.status(400).json({
				message: "Please check the contact form fields.",
				errors: validation.error.flatten().fieldErrors,
			});
		}

		const message: ContactEmailMessage = validation.data;

		try {
			await sendEmail(message);
			return res.status(201).json({ message: "Your message has been sent." });
		} catch (error) {
			console.error(
				"Contact email delivery failed:",
				error instanceof Error ? error.name : "UnknownError",
			);
			return res.status(503).json({
				message: "Email delivery is temporarily unavailable. Please try again later.",
			});
		}
	};
}

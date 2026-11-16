import { Router } from "express";
import { createContactHandler } from "../controllers/contact.controller";
import type { ContactEmailSender } from "../services/contact-email.service";
import { contactRateLimit } from "../middleware/contact-rate-limit.middleware";

export function createContactRouter(sendEmail?: ContactEmailSender) {
	const router = Router();
	router.post("/", contactRateLimit, createContactHandler(sendEmail));
	return router;
}

export default createContactRouter();

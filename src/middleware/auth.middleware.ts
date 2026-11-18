import type { RequestHandler } from "express";
import { accessTokens, auth } from "../auth/index.js";
import type { Account } from "../auth/use-cases.js";

declare global {
	namespace Express {
		interface Request {
			authAccount?: Account;
		}
	}
}

export const requireAuth: RequestHandler = async (req, res, next) => {
	const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(
		req.get("authorization") ?? "",
	)?.[1];
	let userId: string | undefined;
	if (token) {
		try {
			userId = await accessTokens.verify(token);
		} catch {
			// Invalid tokens receive a uniform response without logging the token.
		}
	}
	if (!userId) {
		res.set("WWW-Authenticate", "Bearer")
			.status(401)
			.json({ message: "Unauthorized" });
		return;
	}

	try {
		const account = await auth.me(userId);
		if (!account) {
			res.set("WWW-Authenticate", "Bearer")
				.status(401)
				.json({ message: "Unauthorized" });
			return;
		}
		req.authAccount = account;
	} catch {
		res.status(503).json({ message: "Authentication unavailable" });
		return;
	}
	next();
};

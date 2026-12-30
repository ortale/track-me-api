import { isIP } from "node:net";
import type { Express } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { createBoundedRateStore } from "../auth/rate-limit.js";
import type { networkPolicy } from "../config/network.js";

export function protectApi(
	app: Express,
	policy: ReturnType<typeof networkPolicy>,
) {
	app.set(
		"trust proxy",
		(ip: string, hop: number) =>
			policy.trusted && hop === 0 && ip === policy.proxy,
	);
	app.use((req, res, next) => {
		const fromProxy =
			policy.trusted && req.socket.remoteAddress === policy.proxy;
		const forwarded = req.get("x-forwarded-for");
		if (policy.production || policy.bind !== "127.0.0.1") {
			if (
				!fromProxy ||
				!forwarded ||
				!isIP(forwarded) ||
				req.get("x-forwarded-proto") !== "https"
			) {
				res.sendStatus(403);
				return;
			}
		}
		next();
	});
	const windowMs = 60_000;
	app.use(
		"/api",
		rateLimit({
			windowMs,
			limit: 300,
			store: createBoundedRateStore(windowMs),
			keyGenerator: (req) =>
				ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? "unknown"),
			standardHeaders: "draft-7",
			legacyHeaders: false,
			message: { message: "Too many requests" },
		}),
	);
}

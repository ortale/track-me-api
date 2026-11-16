import type { NextFunction, Request, Response } from "express";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS = 5;

interface RateLimitBucket {
	count: number;
	resetAt: number;
}

const buckets = new Map<string, RateLimitBucket>();
let requestsSinceCleanup = 0;

export function contactRateLimit(
	req: Request,
	res: Response,
	next: NextFunction,
) {
	const now = Date.now();
	const clientKey = req.ip || req.socket.remoteAddress || "unknown";
	let bucket = buckets.get(clientKey);

	if (!bucket || bucket.resetAt <= now) {
		bucket = { count: 0, resetAt: now + WINDOW_MS };
		buckets.set(clientKey, bucket);
	}

	requestsSinceCleanup += 1;
	if (requestsSinceCleanup >= 100) {
		requestsSinceCleanup = 0;
		for (const [ip, storedBucket] of buckets) {
			if (storedBucket.resetAt <= now) buckets.delete(ip);
		}
	}

	res.setHeader("RateLimit-Limit", String(MAX_REQUESTS));
	res.setHeader(
		"RateLimit-Remaining",
		String(Math.max(0, MAX_REQUESTS - bucket.count - 1)),
	);
	res.setHeader("RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));

	if (bucket.count >= MAX_REQUESTS) {
		const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
		res.setHeader("Retry-After", String(retryAfter));
		return res.status(429).json({
			message: "Too many messages. Please try again later.",
		});
	}

	bucket.count += 1;
	return next();
}

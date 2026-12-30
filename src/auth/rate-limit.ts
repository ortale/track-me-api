import { isIP } from "node:net";
import type { Store } from "express-rate-limit";

export function authClientIp(
	trustProxy: boolean,
	peer: string | undefined,
	forwardedFor: string | undefined,
	proxy = "127.0.0.1",
) {
	const loopback =
		peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
	const forwarded = forwardedFor?.trim();
	if (
		trustProxy &&
		(proxy === "127.0.0.1" ? loopback : peer === proxy) &&
		forwarded &&
		isIP(forwarded)
	)
		return forwarded;
	return peer ?? "unknown";
}

export function createBoundedRateStore(
	windowMs: number,
	maxKeys = 10_000,
	now = Date.now,
): Store {
	const hits = new Map<string, number>();
	let resetAt = 0;

	return {
		localKeys: true,
		increment(key) {
			const time = now();
			if (time >= resetAt) {
				hits.clear();
				resetAt = time + windowMs;
			}

			const resetTime = new Date(resetAt);
			const current = hits.get(key);
			// Fail closed for new keys. Evicting active counters would reset their limits.
			if (current === undefined && hits.size >= maxKeys) {
				return { totalHits: Number.MAX_SAFE_INTEGER, resetTime };
			}
			const totalHits = (current ?? 0) + 1;
			hits.set(key, totalHits);
			return { totalHits, resetTime };
		},
		decrement(key) {
			const current = hits.get(key);
			if (current) hits.set(key, current - 1);
		},
		resetKey(key) {
			hits.delete(key);
		},
	};
}

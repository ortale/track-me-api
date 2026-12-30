import { Router } from "express";

export function healthRoutes(probe: () => Promise<unknown>, timeoutMs = 2000) {
	const router = Router();
	router.get("/", (_req, res) => {
		res.json({ status: "ok", service: "track-me-api" });
	});
	let pending: Promise<boolean> | undefined;
	router.get("/ready", async (_req, res) => {
		res.set("Cache-Control", "no-store");
		// Keep a slow database from filling the pool with concurrent probes.
		pending ??= Promise.resolve()
			.then(probe)
			.then(
				() => true,
				() => false,
			)
			.finally(() => {
				pending = undefined;
			});
		let timer: NodeJS.Timeout | undefined;
		const ready = await Promise.race([
			pending,
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeoutMs);
			}),
		]);
		clearTimeout(timer);
		res.status(ready ? 200 : 503).json({
			status: ready ? "ready" : "unavailable",
		});
	});
	return router;
}

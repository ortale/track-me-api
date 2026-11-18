import express, { type ErrorRequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { z } from "zod";
import { accessTokenLifetime } from "../auth/access-tokens.js";
import { auth, authTrustProxy } from "../auth/index.js";
import { authClientIp, createBoundedRateStore } from "../auth/rate-limit.js";
import { requireAuth } from "../middleware/auth.middleware.js";

const router = express.Router();
const json = express.json({ limit: "4kb" });
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const password = z.string().min(1).max(128);
const login = z.object({ email, password });
const registration = z.object({ email, password: password.min(15) });

const rateOptions = {
	windowMs: 15 * 60 * 1000,
	standardHeaders: "draft-7",
	legacyHeaders: false,
	message: { message: "Too many authentication requests" },
} as const;

function limitIp(limit: number) {
	return rateLimit({
		...rateOptions,
		limit,
		store: createBoundedRateStore(rateOptions.windowMs),
		keyGenerator: (req) =>
			ipKeyGenerator(
				authClientIp(
					authTrustProxy,
					req.socket.remoteAddress,
					req.get("x-forwarded-for"),
				),
			),
	});
}

function limitEmail(limit: number) {
	return rateLimit({
		...rateOptions,
		limit,
		standardHeaders: false,
		store: createBoundedRateStore(rateOptions.windowMs),
		skip: (req) => !email.safeParse(req.body?.email).success,
		keyGenerator: (req) => email.parse(req.body.email),
	});
}

router.use((_req, res, next) => {
	res.set("Cache-Control", "no-store");
	next();
});

router.post("/register", limitIp(5), json, limitEmail(5), async (req, res) => {
	const input = registration.safeParse(req.body);
	if (!input.success) {
		res.status(400).json({
			message:
				"Provide a valid email and a password of 15 to 128 characters",
		});
		return;
	}
	await auth.register(input.data.email, input.data.password);
	res.status(202).json({ message: "Registration request accepted" });
});

router.post("/login", limitIp(25), json, limitEmail(10), async (req, res) => {
	const input = login.safeParse(req.body);
	if (!input.success) {
		res.status(400).json({ message: "Invalid authentication request" });
		return;
	}
	const accessToken = await auth.login(input.data.email, input.data.password);
	if (!accessToken) {
		res.status(401).json({ message: "Invalid email or password" });
		return;
	}
	res.json({
		accessToken,
		tokenType: "Bearer",
		expiresIn: accessTokenLifetime,
	});
});

router.get("/me", requireAuth, (req, res) => {
	res.json(req.authAccount);
});

const authErrorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
	if (
		error?.status === 400 ||
		error?.status === 413 ||
		error?.status === 415
	) {
		res.status(error.status).json({
			message: "Invalid authentication request",
		});
		return;
	}
	res.status(503).json({ message: "Authentication unavailable" });
};

router.use(authErrorHandler);
export default router;

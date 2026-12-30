import { network } from "../config/env.js";
import express, { type ErrorRequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { z } from "zod";
import { accessTokenLifetime } from "../auth/access-tokens.js";
import { accessTokens, accountSecurity, auth, authTrustProxy } from "../auth/index.js";
import { authClientIp, createBoundedRateStore } from "../auth/rate-limit.js";
import { requireAuth } from "../middleware/auth.middleware.js";

const json = express.json({ limit: "4kb" });
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const password = z.string().min(1).max(128);
const login = z.object({
	email,
	password,
	deviceName: z.string().trim().min(1).max(100).optional(),
});
const newPassword = password.min(15);
const registration = z.object({ email, password: newPassword });
const emailBody = z.strictObject({ email });
const actionToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const verifyBody = z.strictObject({ token: actionToken, password });
const resetBody = z.strictObject({ token: actionToken, newPassword });
const changeBody = z.strictObject({ currentPassword: password, newPassword });
const deleteAccountBody = z.strictObject({ password });
const invalidRequest = { message: "Invalid authentication request" };
const invalidAction = { message: "Invalid or expired account action" };
const refreshBody = z.strictObject({
	refreshToken: actionToken,
});
const emptyBody = z.strictObject({});
const sessionId = z.uuid();
const invalidRefresh = { message: "Invalid refresh token" };

function tokenResponse(tokens: { accessToken: string; refreshToken: string }) {
	return { ...tokens, tokenType: "Bearer", expiresIn: accessTokenLifetime };
}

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
					network.proxy,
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

import { prisma } from "../lib/prisma.js";
import { googleVerifier, type VerifyIdentity } from "../auth/google-verifier.js";
import { externalAccounts } from "../auth/external-accounts.js";

function configuredVerifier() {
	const id = process.env.GOOGLE_WEB_CLIENT_ID;
	if (!id) return undefined;
	const presenters = (process.env.GOOGLE_ANDROID_CLIENT_IDS ?? "").split(",").filter(Boolean);
	if (![id,...presenters].every(value=>/^[a-z0-9-]+\.apps\.googleusercontent\.com$/.test(value))) throw Error("Invalid OAuth configuration");
	return googleVerifier(id,presenters);
}

export function createAuthRouter(security = accountSecurity, verify: VerifyIdentity | undefined = configuredVerifier()) {
	const router = express.Router();
	router.use((_req, res, next) => {
		res.set("Cache-Control", "no-store");
		next();
	});

	if (verify) {
		const external = externalAccounts(prisma, verify, id => accessTokens.sign(id));
		const proof = z.strictObject({nonce:actionToken, idToken:z.string().min(1).max(12000)});
		const body = express.json({limit:"16kb"});
		const challenges = limitIp(30);
		const submissions = limitIp(20);
		const denied = {message:"Authentication failed"};
		router.post("/google/challenge",challenges,json,async(req,res)=>{
			if(!emptyBody.safeParse(req.body ?? {}).success) return res.status(400).json(invalidRequest);
			return res.json(await external.challenge());
		});
		router.post("/google",submissions,body,async(req,res)=>{
			const input=proof.safeParse(req.body);
			if(!input.success) return res.status(400).json(invalidRequest);
			const result=await external.exchange(input.data.nonce,input.data.idToken);
			return result && !result.deleted ? res.json(tokenResponse(result)) : res.status(401).json(denied);
		});
		router.post("/google/delete/challenge",challenges,requireAuth,json,async(req,res)=>{
			if(!emptyBody.safeParse(req.body ?? {}).success) return res.status(400).json(invalidRequest);
			return res.json(await external.challenge({userId:req.authAccount!.id,sessionId:req.authSessionId!}));
		});
		router.post("/google/delete",submissions,requireAuth,body,async(req,res)=>{
			const input=proof.safeParse(req.body);
			if(!input.success) return res.status(400).json(invalidRequest);
			const result=await external.exchange(input.data.nonce,input.data.idToken,{userId:req.authAccount!.id,sessionId:req.authSessionId!});
			return result?.deleted ? res.status(204).end() : res.status(403).json(denied);
		});
	}

	router.post(
		"/register",
		limitIp(5),
		json,
		limitEmail(5),
		async (req, res) => {
			const input = registration.safeParse(req.body);
			if (!input.success) {
				res.status(400).json({
					message:
						"Provide a valid email and a password of 15 to 128 characters",
				});
				return;
			}
			if (await auth.register(input.data.email, input.data.password)) {
				await security.request(input.data.email, "VERIFY_EMAIL");
			}
			res.status(202).json({ message: "Registration request accepted" });
		},
	);

	const acceptedEmail = {
		message: "If the account is eligible, an email will be sent",
	};
	for (const [path, purpose] of [
		["/resend-verification", "VERIFY_EMAIL"],
		["/forgot-password", "RESET_PASSWORD"],
	] as const) {
		router.post(
			path,
			limitIp(10),
			json,
			limitEmail(4),
			async (req, res) => {
				const input = emailBody.safeParse(req.body);
				if (!input.success) {
					res.status(400).json(invalidRequest);
					return;
				}
				await security.request(input.data.email, purpose);
				res.status(202).json(acceptedEmail);
			},
		);
	}

	router.post("/verify-email", limitIp(10), json, async (req, res) => {
		const input = verifyBody.safeParse(req.body);
		if (
			!input.success ||
			!(await security.verifyEmail(input.data.token, input.data.password))
		) {
			res.status(400).json(invalidAction);
			return;
		}
		res.status(204).end();
	});

	router.post("/reset-password", limitIp(10), json, async (req, res) => {
		const input = resetBody.safeParse(req.body);
		if (
			!input.success ||
			!(await security.resetPassword(
				input.data.token,
				input.data.newPassword,
			))
		) {
			res.status(400).json(invalidAction);
			return;
		}
		res.status(204).end();
	});

	function actor(req: express.Request) {
		return { userId: req.authAccount!.id, sessionId: req.authSessionId! };
	}

	router.post(
		"/change-password",
		limitIp(5),
		requireAuth,
		json,
		async (req, res) => {
			const input = changeBody.safeParse(req.body);
			if (!input.success) {
				res.status(400).json(invalidRequest);
				return;
			}
			const result = await security.changePassword(
				actor(req),
				input.data.currentPassword,
				input.data.newPassword,
			);
			if (result === "unchanged") {
				res.status(400).json({
					message: "Choose a different password",
				});
				return;
			}
			if (result === "denied") {
				res.status(401).json({ message: "Authentication failed" });
				return;
			}
			res.status(204).end();
		},
	);

	router.delete(
		"/account",
		limitIp(5),
		requireAuth,
		json,
		async (req, res) => {
			const input = deleteAccountBody.safeParse(req.body);
			if (!input.success) {
				res.status(400).json(invalidRequest);
				return;
			}
			if (
				!(await security.deleteAccount(actor(req), input.data.password))
			) {
				res.status(401).json({ message: "Authentication failed" });
				return;
			}
			res.status(204).end();
		},
	);

	router.post(
		"/login",
		limitIp(25),
		json,
		limitEmail(10),
		async (req, res) => {
			const input = login.safeParse(req.body);
			if (!input.success) {
				res.status(400).json({
					message: "Invalid authentication request",
				});
				return;
			}
			const tokens = await auth.login(
				input.data.email,
				input.data.password,
				input.data.deviceName,
			);
			if (!tokens) {
				res.status(401).json({ message: "Invalid email or password" });
				return;
			}
			res.json(tokenResponse(tokens));
		},
	);

	router.post("/refresh", limitIp(60), json, async (req, res) => {
		const input = refreshBody.safeParse(req.body);
		const tokens = input.success
			? await auth.refresh(input.data.refreshToken)
			: null;
		if (!tokens) {
			res.status(401).json(invalidRefresh);
			return;
		}
		res.json(tokenResponse(tokens));
	});

	const logoutLimit = limitIp(30);
	router.post("/logout", logoutLimit, json, async (req, res) => {
		const input = refreshBody.safeParse(req.body);
		if (!input.success) {
			res.status(400).json(invalidRefresh);
			return;
		}
		await auth.logout(input.data.refreshToken);
		res.status(204).end();
	});

	router.post(
		"/logout-all",
		logoutLimit,
		requireAuth,
		json,
		async (req, res) => {
			if (!emptyBody.safeParse(req.body ?? {}).success) {
				res.status(400).json({
					message: "Invalid authentication request",
				});
				return;
			}
			const ended = await auth.logoutAll({
				userId: req.authAccount!.id,
				sessionId: req.authSessionId!,
			});
			if (!ended) {
				res.set("WWW-Authenticate", "Bearer")
					.status(401)
					.json({ message: "Unauthorized" });
				return;
			}
			res.status(204).end();
		},
	);

	router.get("/sessions", requireAuth, async (req, res) => {
		const sessions = await auth.listSessions(req.authAccount!.id);
		res.json(
			sessions.map((session) => ({
				...session,
				current: session.id === req.authSessionId,
			})),
		);
	});

	router.delete(
		"/sessions/:id",
		logoutLimit,
		requireAuth,
		json,
		async (req, res) => {
			const id = sessionId.safeParse(req.params.id);
			if (!id.success || !emptyBody.safeParse(req.body ?? {}).success) {
				res.status(400).json({
					message: "Invalid authentication request",
				});
				return;
			}
			const ended = await auth.revokeSession(
				{ userId: req.authAccount!.id, sessionId: req.authSessionId! },
				id.data,
			);
			if (ended === null) {
				res.set("WWW-Authenticate", "Bearer")
					.status(401)
					.json({ message: "Unauthorized" });
				return;
			}
			if (!ended) {
				res.status(404).json({ message: "Session not found" });
				return;
			}
			res.status(204).end();
		},
	);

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
	return router;
}

export default createAuthRouter();

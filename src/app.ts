import "dotenv/config";

import cors from "cors";
import express, { type ErrorRequestHandler } from "express";

import { authTrustProxy } from "./auth/index.js";
import { env } from "./config/env";
import { prisma } from "./lib/prisma";
import { createShutdown } from "./lib/shutdown";
import { requestErrorHandler } from "./middleware/request-error.middleware.js";
import authRoutes from "./routes/auth.routes.js";
import healthRoutes from "./routes/health.routes";
import journeyV2Routes from "./routes/journey-v2.routes.js";
import journeyRoutes from "./routes/journey.routes";
import profileRoutes from "./routes/profile.routes";
import { createContactRouter } from "./routes/contact.routes";

const app = express();
const contactRoutePath = "/api/v1/contact";

app.disable("x-powered-by");
// Render terminates the public request before it reaches this Express process.
app.set("trust proxy", 1);

const apiCors = cors({
	origin:
		env.CORS_ORIGIN === "*"
			? "*"
			: env.CORS_ORIGIN.split(",").map((origin) => origin.trim()),
});

app.use((req, res, next) => {
	if (
		req.path === contactRoutePath ||
		req.path.startsWith(`${contactRoutePath}/`)
	) {
		return next();
	}
	return apiCors(req, res, next);
});

const contactOrigins = env.CONTACT_CORS_ORIGINS.split(",")
	.map((origin) => origin.trim())
	.filter(Boolean);

app.use(
	contactRoutePath,
	cors({ origin: contactOrigins }),
	express.json({ limit: "16kb" }),
	createContactRouter(),
);

const contactBodyErrorHandler: ErrorRequestHandler = (error, _req, res, next) => {
	const parseError = error as { status?: number; type?: string };
	if (parseError?.type === "entity.too.large") {
		return res.status(413).json({ message: "Contact request is too large." });
	}
	if (parseError?.status === 400) {
		return res.status(400).json({ message: "Contact request must contain valid JSON." });
	}
	return next(error);
};

app.use(contactRoutePath, contactBodyErrorHandler);
app.use("/api/v1/auth", authRoutes);
app.use(express.json({ limit: "1mb" }));

app.use("/api/v1/health", healthRoutes);
app.use("/api/v1/profile", profileRoutes);
app.use("/api/v1/journeys", journeyRoutes);
app.use("/api/v2/journeys", journeyV2Routes);

app.use((_req, res) => {
	res.status(404).json({
		message: "Route not found",
	});
});

app.use(requestErrorHandler);

const reportListening = () => {
	console.log(`Track Me API running on port ${env.PORT}`);
};
const server = authTrustProxy
	? app.listen(env.PORT, "127.0.0.1", reportListening)
	: app.listen(env.PORT, reportListening);

const shutdown = createShutdown(server, () => prisma.$disconnect());
let shuttingDown = false;

const handleSignal = (signal: NodeJS.Signals) => {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`${signal} received. Shutting down...`);
	void shutdown().catch(() => {
		console.error("Failed to shut down cleanly.");
		process.exitCode = 1;
	});
};

process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);

export { app };

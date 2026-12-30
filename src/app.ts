import "dotenv/config";

import cors from "cors";
import express, { type ErrorRequestHandler } from "express";

import { protectApi } from "./middleware/edge.js";
import { env, network } from "./config/env";
import { prisma } from "./lib/prisma";
import { createShutdown } from "./lib/shutdown";
import { requestErrorHandler } from "./middleware/request-error.middleware.js";
import authRoutes from "./routes/auth.routes.js";
import { healthRoutes } from "./routes/health.routes";
import journeyV2Routes from "./routes/journey-v2.routes.js";
import journeyRoutes from "./routes/journey.routes";
import profileRoutes from "./routes/profile.routes";
import { createContactRouter } from "./routes/contact.routes";

const app = express();
const contactRoutePath = "/api/v1/contact";

app.disable("x-powered-by");
protectApi(app, network);
const apiCors = cors({ origin: network.apiOrigins });

app.use((req, res, next) => {
	if (
		req.path === contactRoutePath ||
		req.path.startsWith(`${contactRoutePath}/`)
	) {
		return next();
	}
	return apiCors(req, res, next);
});

app.use(
	contactRoutePath,
	cors({ origin: network.contactOrigins }),
	express.json({ limit: "16kb" }),
	createContactRouter(),
);

const contactBodyErrorHandler: ErrorRequestHandler = (
	error,
	_req,
	res,
	next,
) => {
	const parseError = error as { status?: number; type?: string };
	if (parseError?.type === "entity.too.large") {
		return res
			.status(413)
			.json({ message: "Contact request is too large." });
	}
	if (parseError?.status === 400) {
		return res
			.status(400)
			.json({ message: "Contact request must contain valid JSON." });
	}
	return next(error);
};

app.use(contactRoutePath, contactBodyErrorHandler);
app.use("/api/v1/auth", authRoutes);
app.use("/api/v2/journeys", journeyV2Routes);
app.use(express.json({ limit: "1mb" }));

app.use(
	"/api/v1/health",
	healthRoutes(() => prisma.$queryRaw`SELECT 1`),
);
app.use("/api/v1/profile", profileRoutes);
app.use("/api/v1/journeys", journeyRoutes);

app.use((_req, res) => {
	res.status(404).json({
		message: "Route not found",
	});
});

app.use(requestErrorHandler);

const reportListening = () => {
	console.log(`Track Me API running on port ${env.PORT}`);
};
const server = app.listen(env.PORT, network.bind, reportListening);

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

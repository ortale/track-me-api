import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { prisma } from "../lib/prisma.js";
import {
	json,
	Router,
	type ErrorRequestHandler,
	type Request,
	type RequestHandler,
	type Response,
} from "express";
import { isJourneyContention } from "../journeys/lock-journey.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { createJourneyLifecycle } from "../journeys/lifecycle.js";
import {
	canonicalUuid,
	createJourneyInput,
	transitionJourneyInput,
} from "../journeys/lifecycle-validation.js";
import { prismaJourneyLifecycle } from "../journeys/prisma-lifecycle.js";
import {
	batchInput,
	maxBatchPoints,
	normalizeBatch,
	pointPageInput,
} from "../journeys/gps.js";
import { prismaGps } from "../journeys/prisma-gps.js";

const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: "draft-7", legacyHeaders: false }));

// Finished V2 resources are immutable. Re-scan from the beginning on each
// reconciliation so a late finish with a smaller UUID cannot be missed.
const savedPage = z.strictObject({
	after: canonicalUuid.optional(),
	limit: z.string().regex(/^[1-9][0-9]?$/).transform(Number).pipe(z.int().max(50)).optional().default(25),
});
router.get("/", requireAuth, async (req, res) => {
	const page = savedPage.safeParse(req.query);
	if (!page.success) {
		res.status(400).json({ code: "INVALID_SAVED_PAGE" });
		return;
	}
	const { after, limit } = page.data;
	const rows = await prisma.journey.findMany({
		where: {
			userId: req.authAccount!.id, protocolVersion: 2, lifecycleState: "FINISHED",
			clientJourneyId: after ? { gt: after } : { not: null },
			finishedAt: { not: null }, finalGpsSequence: { not: null },
		},
		orderBy: { clientJourneyId: "asc" }, take: limit + 1,
		select: { clientJourneyId: true, name: true, startedAt: true, finishedAt: true,
			lifecycleVersion: true, finalGpsSequence: true },
	});
	const journeys = rows.slice(0, limit).map(({ lifecycleVersion, finalGpsSequence, ...row }) => ({
		...row, version: lifecycleVersion, finalSequence: Number(finalGpsSequence),
	}));
	res.json({ journeys, nextCursor: rows.length > limit ? journeys.at(-1)!.clientJourneyId : null });
});

const lifecycle = createJourneyLifecycle(prismaJourneyLifecycle);
const invalid = { message: "Invalid journey request" };

const batchBodyError: ErrorRequestHandler = (error, _req, res, next) => {
	if (error?.type === "entity.too.large") {
		res.status(413).json({ code: "BATCH_BODY_TOO_LARGE" });
		return;
	}
	if (error?.type === "entity.parse.failed") {
		res.status(400).json({ code: "INVALID_POINT_BATCH" });
		return;
	}
	next(error);
};

const batchCountLimit: RequestHandler = (req, res, next) => {
	if (
		Array.isArray(req.body?.points) &&
		req.body.points.length > maxBatchPoints
	) {
		res.status(400).json({ code: "INVALID_POINT_BATCH" });
		return;
	}
	next();
};

router.put(
	"/:clientJourneyId/point-batches/:batchId",
	json({ limit: "256kb" }),
	batchBodyError,
	batchCountLimit,
	requireAuth,
	async (
		req: Request<{ clientJourneyId: string; batchId: string }>,
		res: Response,
	) => {
		const journeyId = canonicalUuid.safeParse(req.params.clientJourneyId);
		const batchId = canonicalUuid.safeParse(req.params.batchId);
		const input = batchInput.safeParse(req.body);
		if (!journeyId.success || !batchId.success || !input.success) {
			res.status(400).json({ code: "INVALID_POINT_BATCH" });
			return;
		}
		const batch = normalizeBatch(input.data.points);
		if (!batch) {
			res.status(409).json({ code: "POINT_CONFLICT" });
			return;
		}
		const result = await prismaGps.upload(
			req.authAccount!.id,
			journeyId.data,
			batchId.data,
			batch.points,
			batch.fingerprint,
		);
		if (!result) {
			res.status(404).json({ message: "Journey not found" });
			return;
		}
		if ("conflict" in result) {
			res.status(409).json({ code: result.conflict });
			return;
		}
		res.json(result.receipt);
	},
);

router.get("/:clientJourneyId/points", requireAuth, async (req, res) => {
	const id = canonicalUuid.safeParse(req.params.clientJourneyId);
	const page = pointPageInput.safeParse(req.query);
	if (!id.success || !page.success) {
		res.status(400).json({ code: "INVALID_POINT_PAGE" });
		return;
	}
	const result = await prismaGps.list(
		req.authAccount!.id,
		id.data,
		page.data.after,
		page.data.limit,
	);
	if (!result) {
		res.status(404).json({ message: "Journey not found" });
		return;
	}
	res.json(result);
});

router.use(json({ limit: "1mb" }));

router.put("/:clientJourneyId", requireAuth, async (req, res) => {
	const id = canonicalUuid.safeParse(req.params.clientJourneyId);
	const input = createJourneyInput.safeParse(req.body);
	if (!id.success || !input.success) {
		res.status(400).json(invalid);
		return;
	}
	const result = await lifecycle.create(
		req.authAccount!.id,
		id.data,
		input.data,
	);
	if ("conflict" in result) {
		res.status(409).json({ code: result.conflict });
		return;
	}
	res.status(result.created ? 201 : 200).json(result.journey);
});

router.post("/:clientJourneyId/transitions", requireAuth, async (req, res) => {
	const id = canonicalUuid.safeParse(req.params.clientJourneyId);
	const input = transitionJourneyInput.safeParse(req.body);
	if (!id.success || !input.success) {
		res.status(400).json(invalid);
		return;
	}
	const result = await lifecycle.transition(
		req.authAccount!.id,
		id.data,
		input.data,
	);
	if (!result) {
		res.status(404).json({ message: "Journey not found" });
		return;
	}
	if ("conflict" in result) {
		const { conflict, ...details } = result;
		res.status(409).json({ code: conflict, ...details });
		return;
	}
	res.json(result.receipt);
});

const journeyContentionError: ErrorRequestHandler = (
	error,
	_req,
	res,
	next,
) => {
	if (isJourneyContention(error)) {
		res.set("Retry-After", "1").status(503).json({ code: "JOURNEY_BUSY" });
		return;
	}
	next(error);
};
router.use(journeyContentionError);

export default router;

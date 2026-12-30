import { journeyError } from "../lib/journey-log.js";
import { Router, type RequestHandler } from "express";
import { requireAuth } from "../middleware/auth.middleware";
import {
	createJourney,
	createJourneyPoint,
	createJourneyPoints,
	deleteJourney,
	deleteJourneyPoints,
	getJourney,
	listJourneyPoints,
	updateJourney,
} from "../controllers/journey.controller";

import { prisma } from "../lib/prisma.js";

const router = Router();

const legacyOnly =
	(errorMessage: string): RequestHandler<{ id: string }> =>
	async (req, res, next) => {
		try {
			const managed = await prisma.journey.findUnique({
				where: { id: req.params.id, protocolVersion: 2 },
				select: { id: true },
			});
			if (managed) {
				res.status(404).json({ message: "Journey not found" });
				return;
			}
		} catch {
			res.status(500).json({ message: errorMessage });
			return;
		}
		next();
	};

router.get("/", requireAuth, async (req, res) => {
	try {
		const journeys = await prisma.journey.findMany({
			where: { userId: req.authAccount!.id, protocolVersion: 1 },
			orderBy: { startedAt: "desc" },
		});
		res.json(journeys);
	} catch (error) {
		journeyError("List journeys", error);
		res.status(500).json({ message: "Failed to retrieve journeys" });
	}
});
router.post("/", requireAuth, createJourney);

router.get(
	"/:id",
	requireAuth,
	legacyOnly("Failed to retrieve journey"),
	getJourney,
);
router.put(
	"/:id",
	requireAuth,
	legacyOnly("Failed to update journey"),
	updateJourney,
);
router.delete(
	"/:id",
	requireAuth,
	legacyOnly("Failed to delete journey"),
	deleteJourney,
);

router.get(
	"/:id/points",
	requireAuth,
	legacyOnly("Failed to retrieve journey points"),
	listJourneyPoints,
);
router.post(
	"/:id/points",
	requireAuth,
	legacyOnly("Failed to create journey point"),
	createJourneyPoint,
);
router.post(
	"/:id/points/bulk",
	requireAuth,
	legacyOnly("Failed to create journey points"),
	createJourneyPoints,
);
router.delete(
	"/:id/points",
	requireAuth,
	legacyOnly("Failed to delete journey points"),
	deleteJourneyPoints,
);

export default router;

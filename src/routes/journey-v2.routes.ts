import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { createJourneyLifecycle } from "../journeys/lifecycle.js";
import {
	canonicalUuid,
	createJourneyInput,
	transitionJourneyInput,
} from "../journeys/lifecycle-validation.js";
import { prismaJourneyLifecycle } from "../journeys/prisma-lifecycle.js";

const router = Router();
const lifecycle = createJourneyLifecycle(prismaJourneyLifecycle);
const invalid = { message: "Invalid journey request" };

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
		res.status(409).json({ code: result.conflict });
		return;
	}
	res.json(result.receipt);
});

export default router;

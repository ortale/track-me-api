import type { Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { z } from "zod";

const updateProfileSchema = z.object({
	name: z.string().trim().min(1, "Name is required").max(100),
});

export function getProfile(req: Request, res: Response) {
	const { emailVerifiedAt: _emailVerifiedAt, ...profile } = req.authAccount!;
	return res.json(profile);
}

export async function updateProfile(req: Request, res: Response) {
	try {
		const validation = updateProfileSchema.safeParse(req.body);
		if (!validation.success) {
			return res.status(400).json({
				message: "Invalid profile data",
				errors: validation.error.flatten().fieldErrors,
			});
		}

		const user = await prisma.user.update({
			where: { id: req.authAccount!.id },
			data: { name: validation.data.name },
			select: {
				id: true,
				name: true,
				email: true,
				createdAt: true,
				updatedAt: true,
			},
		});
		return res.json(user);
	} catch {
		return res.status(500).json({ message: "Failed to update profile" });
	}
}

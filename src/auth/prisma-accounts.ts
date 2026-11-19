import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import type { AccountRepository } from "./use-cases.js";

export const prismaAccounts: AccountRepository = {
	async create(email, passwordHash) {
		try {
			await prisma.user.create({
				data: { email, passwordHash },
				select: { id: true },
			});
		} catch (error) {
			// The database arbitrates concurrent attempts to register the same email.
			if (!(
				error instanceof Prisma.PrismaClientKnownRequestError &&
				error.code === "P2002"
			)) {
				throw error;
			}
		}
	},
	findCredentials(email) {
		return prisma.user.findUnique({
			where: { email, disabledAt: null },
			select: { id: true, passwordHash: true },
		});
	},
};

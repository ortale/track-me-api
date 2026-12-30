import { Prisma } from "../generated/prisma/client.js";

export function journeyError(operation: string, error: unknown) {
	const code =
		error instanceof Prisma.PrismaClientKnownRequestError &&
		/^P\d{4}$/.test(error.code)
			? error.code
			: "unexpected";
	// Never serialize the exception, query, metadata or user-controlled fields.
	console.error("Journey operation failed", { operation, code });
}

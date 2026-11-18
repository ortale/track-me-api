import { randomBytes } from "node:crypto";
import { argon2id, hash, verify } from "argon2";

const parameters = {
	type: argon2id,
	memoryCost: 19_456,
	timeCost: 2,
	parallelism: 1,
} as const;
let dummyHash: Promise<string> | undefined;
let activeOperations = 0;

async function runPasswordOperation<T>(operation: () => Promise<T>) {
	if (activeOperations >= 4)
		throw new Error("Password hashing capacity reached");
	activeOperations++;
	try {
		return await operation();
	} finally {
		activeOperations--;
	}
}

export const passwords = {
	hash: (password: string) =>
		runPasswordOperation(() => hash(password, parameters)),
	verify: (password: string, passwordHash: string | null) =>
		runPasswordOperation(async () => {
			// Every login performs Argon2id, including for an unknown email.
			dummyHash ??= hash(randomBytes(32), parameters);
			const dummy = await dummyHash;
			const matches = await verify(passwordHash ?? dummy, password);
			return passwordHash !== null && matches;
		}),
};

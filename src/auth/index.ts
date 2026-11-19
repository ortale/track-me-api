import { z } from "zod";
import { sendAccountEmail } from "../services/account-email.service.js";
import { createAccountSecurity } from "./account-security.js";
import { prismaAccountSecurity } from "./prisma-account-security.js";
import { createAccessTokens } from "./access-tokens.js";
import { passwords } from "./passwords.js";
import { prismaAccounts } from "./prisma-accounts.js";
import { prismaSessions } from "./prisma-sessions.js";
import { refreshTokens } from "./refresh-tokens.js";
import { createAuthUseCases } from "./use-cases.js";

const keyId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const configResult = z
	.object({
		JWT_ISSUER: z.string().trim().min(1),
		JWT_AUDIENCE: z.string().trim().min(1),
		JWT_ACTIVE_KEY_ID: keyId,
		JWT_KEYS: z.string().min(1),
		AUTH_TRUST_PROXY: z.enum(["true", "false"]).default("false"),
	})
	.safeParse(process.env);
if (!configResult.success) {
	const fields = configResult.error.issues.map(({ path }) => path.join("."));
	throw new Error(
		`Invalid authentication configuration in ${fields.join(", ")}`,
	);
}
const config = configResult.data;

function readKeyRing(raw: string) {
	try {
		const keys = z.record(keyId, z.string()).parse(JSON.parse(raw));
		return new Map(
			Object.entries(keys).map(([id, encoded]) => {
				const key = Buffer.from(encoded, "base64");
				if (key.length !== 32 || key.toString("base64") !== encoded)
					throw new Error();
				return [id, key];
			}),
		);
	} catch {
		throw new Error(
			"JWT_KEYS must be a JSON object of key IDs and base64-encoded 32-byte keys",
		);
	}
}

export const authTrustProxy = config.AUTH_TRUST_PROXY === "true";
export const accessTokens = createAccessTokens({
	issuer: config.JWT_ISSUER,
	audience: config.JWT_AUDIENCE,
	activeKeyId: config.JWT_ACTIVE_KEY_ID,
	keys: readKeyRing(config.JWT_KEYS),
});
export const auth = createAuthUseCases(
	prismaAccounts,
	passwords,
	accessTokens,
	prismaSessions,
	refreshTokens,
);

export const accountSecurity = createAccountSecurity(
	prismaAccountSecurity,
	passwords,
	refreshTokens,
	sendAccountEmail,
);

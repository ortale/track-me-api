import { SignJWT, errors, jwtVerify } from "jose";
import { z } from "zod";
import type { SessionIdentity } from "./sessions.js";

export const accessTokenLifetime = 15 * 60;
const algorithm = "HS256";
const type = "at+jwt";
const claims = z
	.object({
		sub: z.uuid(),
		sid: z.uuid(),
		aud: z.string(),
		iat: z.int().nonnegative(),
		exp: z.int().nonnegative(),
	})
	.refine(({ iat, exp }) => exp > iat && exp - iat <= accessTokenLifetime);

export function createAccessTokens(config: {
	issuer: string;
	audience: string;
	activeKeyId: string;
	keys: ReadonlyMap<string, Uint8Array>;
}) {
	const signingKey = config.keys.get(config.activeKeyId);
	if (!signingKey)
		throw new Error("The active JWT key ID must exist in the key ring");

	return {
		sign({ userId, sessionId }: SessionIdentity) {
			const issuedAt = Math.floor(Date.now() / 1000);
			return new SignJWT({ sid: sessionId })
				.setProtectedHeader({
					alg: algorithm,
					typ: type,
					kid: config.activeKeyId,
				})
				.setSubject(userId)
				.setIssuer(config.issuer)
				.setAudience(config.audience)
				.setIssuedAt(issuedAt)
				.setExpirationTime(issuedAt + accessTokenLifetime)
				.sign(signingKey);
		},
		async verify(token: string) {
			const { payload } = await jwtVerify(
				token,
				({ kid }) => {
					const key = kid ? config.keys.get(kid) : undefined;
					if (!key) throw new errors.JWKSNoMatchingKey();
					return key;
				},
				{
					algorithms: [algorithm],
					typ: type,
					issuer: config.issuer,
					audience: config.audience,
					requiredClaims: ["sub", "sid", "exp", "iat"],
					maxTokenAge: accessTokenLifetime,
				},
			);
			const { sub: userId, sid: sessionId } = claims.parse(payload);
			return { userId, sessionId };
		},
	};
}

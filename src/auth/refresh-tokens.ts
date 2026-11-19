import { createHash, randomBytes } from "node:crypto";
import type { RefreshTokenCodec } from "./sessions.js";

function digest(token: string) {
	return createHash("sha256").update(token, "ascii").digest();
}

export const refreshTokens: RefreshTokenCodec = {
	digest,
	generate() {
		const token = randomBytes(32).toString("base64url");
		return { token, digest: digest(token) };
	},
};

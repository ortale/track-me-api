import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey, customFetch } from "jose";
import { get } from "node:https";
import { z } from "zod";

// The optional private TCP relay passes TLS through. Only Google terminates it.
const endpoint = new URL("https://www.googleapis.com/oauth2/v3/certs");
const keys = createRemoteJWKSet(endpoint, {
	timeoutDuration: 5000,
	cooldownDuration: 30000,
	[customFetch]: async (url, options) => {
		if (String(url) !== endpoint.href) throw Error("Unexpected key source");
		if (process.env.GOOGLE_KEY_RELAY !== "enabled")
			return fetch(endpoint, { signal: options.signal, redirect: "error" });
		return new Promise<Response>((resolve, reject) => {
			const request = get({
				host: "googlekeys", port: 9443, servername: endpoint.hostname,
				headers: { Host: endpoint.hostname }, path: endpoint.pathname,
				signal: options.signal, rejectUnauthorized: true,
			}, (res) => {
				let data = "";
				res.setEncoding("utf8");
				res.on("data", chunk => {
					data += chunk;
					if (data.length > 65536) res.destroy(Error("Oversized key response"));
				});
				res.on("error", reject);
				res.on("end", () => res.statusCode === 200 ? resolve(new Response(data)) : reject(Error("Key service unavailable")));
			});
			request.on("error", reject);
		});
	},
});
export type VerifiedIdentity = { provider: "google"; subject: string; email: string; issuedAt: number };
export type VerifyIdentity = (token: string, nonce: string) => Promise<VerifiedIdentity | null>;

export function googleVerifier(audience: string, presenters: string[], key: JWTVerifyGetKey = keys): VerifyIdentity {
	return async (token, nonce) => {
		if (!audience || !nonce) return null;
		try {
			const { payload: p } = await jwtVerify(token, key, {
				algorithms: ["RS256"], audience, issuer: ["accounts.google.com", "https://accounts.google.com"],
				requiredClaims: ["sub","iat","exp","nonce","email","email_verified"], maxTokenAge: 180,
			});
			const mail = z.email().max(254).safeParse(p.email);
			if (p.aud !== audience || (p.azp !== undefined && p.azp !== audience &&
				(typeof p.azp !== "string" || !presenters.includes(p.azp))) ||
				typeof p.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(p.sub) ||
				p.email_verified !== true || !mail.success || p.nonce !== nonce ||
				!Number.isSafeInteger(p.iat) || !p.iat || !p.exp || p.exp <= p.iat) return null;
			return {provider:"google", subject:p.sub, email:mail.data.toLowerCase(), issuedAt:p.iat*1000};
		} catch { return null; }
	};
}

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { decodeJwt, SignJWT, type JWTPayload } from "jose";
import {
	accessTokenLifetime,
	createAccessTokens,
} from "../src/auth/access-tokens.js";

const oldKey = randomBytes(32);
const newKey = randomBytes(32);
const keys = new Map([
	["old", oldKey],
	["new", newKey],
]);
const issuer = "track-me-test";
const audience = "track-me-test-api";
const userId = randomUUID();
const sessionId = randomUUID();
const identity = { userId, sessionId };
const active = createAccessTokens({
	issuer,
	audience,
	activeKeyId: "new",
	keys,
});

test("access tokens contain minimal claims and support key rotation", async () => {
	const token = await active.sign(identity);
	assert.deepEqual(await active.verify(token), identity);
	const claims = decodeJwt(token);
	assert.deepEqual(Object.keys(claims).sort(), [
		"aud",
		"exp",
		"iat",
		"iss",
		"sid",
		"sub",
	]);
	assert.equal(claims.exp! - claims.iat!, accessTokenLifetime);

	const old = createAccessTokens({
		issuer,
		audience,
		activeKeyId: "old",
		keys,
	});
	const oldToken = await old.sign(identity);
	assert.deepEqual(await active.verify(oldToken), identity);
	const retired = createAccessTokens({
		issuer,
		audience,
		activeKeyId: "new",
		keys: new Map([["new", newKey]]),
	});
	await assert.rejects(retired.verify(oldToken), {
		code: "ERR_JWKS_NO_MATCHING_KEY",
	});
});

function signed({
	expired = false,
	key = newKey,
	tokenAudience = audience,
	algorithm = "HS256",
}: {
	expired?: boolean;
	key?: Buffer;
	tokenAudience?: string;
	algorithm?: string;
} = {}) {
	const now = Math.floor(Date.now() / 1000);
	return new SignJWT({ sid: sessionId })
		.setProtectedHeader({ alg: algorithm, typ: "at+jwt", kid: "new" })
		.setSubject(userId)
		.setIssuer(issuer)
		.setAudience(tokenAudience)
		.setIssuedAt(now - 15)
		.setExpirationTime(expired ? now - 1 : now + 60)
		.sign(key);
}

test("expired access tokens are rejected", async () => {
	await assert.rejects(active.verify(await signed({ expired: true })), {
		code: "ERR_JWT_EXPIRED",
	});
});

test("invalid signatures, algorithms and audiences are rejected", async () => {
	await assert.rejects(
		active.verify(await signed({ key: randomBytes(32) })),
		{ code: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" },
	);
	await assert.rejects(
		active.verify(
			await signed({ algorithm: "HS384", key: randomBytes(48) }),
		),
		{ code: "ERR_JOSE_ALG_NOT_ALLOWED" },
	);
	await assert.rejects(
		active.verify(await signed({ tokenAudience: "other-api" })),
		{ code: "ERR_JWT_CLAIM_VALIDATION_FAILED" },
	);
});

function withClaims(payload: JWTPayload, kid = "new") {
	const now = Math.floor(Date.now() / 1000);
	return new SignJWT({
		iss: issuer,
		aud: audience,
		sub: userId,
		sid: sessionId,
		iat: now,
		exp: now + 60,
		...payload,
	})
		.setProtectedHeader({ alg: "HS256", typ: "at+jwt", kid })
		.sign(newKey);
}

test("unknown key IDs and wrong issuers are rejected", async () => {
	await assert.rejects(active.verify(await withClaims({}, "unknown")), {
		code: "ERR_JWKS_NO_MATCHING_KEY",
	});
	await assert.rejects(
		active.verify(await withClaims({ iss: "other-issuer" })),
		{
			code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
		},
	);
});

test("missing expiry, missing issued-at and malformed subjects are rejected", async () => {
	await assert.rejects(active.verify(await withClaims({ exp: undefined })), {
		code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
	});
	await assert.rejects(active.verify(await withClaims({ iat: undefined })), {
		code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
	});
	await assert.rejects(
		active.verify(await withClaims({ sub: "not-a-user-id" })),
	);
});

test("noncanonical audiences, fractional timestamps and excessive lifetimes are rejected", async () => {
	const now = Math.floor(Date.now() / 1000);
	for (const invalid of [
		{ aud: [audience, "another-api"] },
		{ exp: now + 1.5 },
		{ exp: now + accessTokenLifetime + 30 },
	]) {
		await assert.rejects(active.verify(await withClaims(invalid)));
	}
});

test("access tokens require a valid session ID", async () => {
	await assert.rejects(active.verify(await withClaims({ sid: undefined })), {
		code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
	});
	await assert.rejects(
		active.verify(await withClaims({ sid: "not-a-session" })),
	);
});

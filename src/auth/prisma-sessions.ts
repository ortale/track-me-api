import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import {
	absoluteSessionLifetimeMs,
	inactivityDeadline,
	type SessionIdentity,
	type TokenDigest,
} from "./sessions.js";
import type { SessionRepository } from "./use-cases.js";

const eligibleAccount = {
	disabledAt: null,
	emailVerifiedAt: { not: null },
	OR: [{ passwordHash: { not: null } }, { identities: { some: { provider: "google" } } }],
	email: { not: null },
} satisfies Prisma.UserWhereInput;
const sessionFields = {
	id: true,
	deviceName: true,
	createdAt: true,
	lastActivityAt: true,
	inactiveExpiresAt: true,
	absoluteExpiresAt: true,
} satisfies Prisma.AuthSessionSelect;

function activeAt(now: Date) {
	return {
		revokedAt: null,
		inactiveExpiresAt: { gt: now },
		absoluteExpiresAt: { gt: now },
	} satisfies Prisma.AuthSessionWhereInput;
}

export async function startSession(tx: Prisma.TransactionClient, userId: string, deviceName: string | undefined, digest: TokenDigest, now: Date) {
	const absoluteExpiresAt = new Date(
		now.getTime() + absoluteSessionLifetimeMs,
	);
	const inactiveExpiresAt = inactivityDeadline(
		now,
		absoluteExpiresAt,
	);
	const { id } = await tx.authSession.create({
		data: {
			userId,
			deviceName,
			createdAt: now,
			lastActivityAt: now,
			absoluteExpiresAt,
			inactiveExpiresAt,
			refreshTokens: {
				create: {
					digest,
					issuedAt: now,
					expiresAt: inactiveExpiresAt,
				},
			},
		},
		select: { id: true },
	});
	return { userId, sessionId: id };
}

export function createPrismaSessions(db: PrismaClient): SessionRepository {
	// Serialize session writes with other sessions, account status changes, and deletion.
	async function withAccountLock<T>(
		userId: string,
		work: (tx: Prisma.TransactionClient, now: Date) => Promise<T>,
	): Promise<T | null> {
		return db.$transaction(
			async (tx) => {
				const rows = await tx.$queryRaw<{ id: string }[]>`
			SELECT id FROM \`User\`
			WHERE id = ${userId} AND disabledAt IS NULL
				AND (passwordHash IS NOT NULL OR EXISTS (SELECT 1 FROM ExternalIdentity e WHERE e.userId = \`User\`.id AND e.provider = 'google')) AND email IS NOT NULL AND emailVerifiedAt IS NOT NULL
			FOR UPDATE
		`;
				return rows.length ? work(tx, new Date()) : null;
			},
			{ isolationLevel: "ReadCommitted" },
		);
	}

	async function withActiveToken<T>(
		digest: TokenDigest,
		work: (
			tx: Prisma.TransactionClient,
			session: SessionIdentity & { absoluteExpiresAt: Date },
			now: Date,
			rotated: boolean,
		) => Promise<T>,
	): Promise<T | null> {
		const lookup = await db.refreshToken.findUnique({
			where: { digest },
			select: { session: { select: { userId: true } } },
		});
		if (!lookup) return null;

		return withAccountLock(lookup.session.userId, async (tx, now) => {
			const token = await tx.refreshToken.findUnique({
				where: {
					digest,
					expiresAt: { gt: now },
					session: {
						userId: lookup.session.userId,
						...activeAt(now),
					},
				},
				select: {
					rotatedAt: true,
					session: {
						select: {
							id: true,
							userId: true,
							absoluteExpiresAt: true,
						},
					},
				},
			});
			if (!token) return null;

			const { id: sessionId, userId, absoluteExpiresAt } = token.session;
			return work(
				tx,
				{ sessionId, userId, absoluteExpiresAt },
				now,
				token.rotatedAt !== null,
			);
		});
	}

	function withActiveActor<T>(
		actor: SessionIdentity,
		work: (tx: Prisma.TransactionClient, now: Date) => Promise<T>,
	) {
		return withAccountLock(actor.userId, async (tx, now) => {
			const active = await tx.authSession.findUnique({
				where: {
					id: actor.sessionId,
					userId: actor.userId,
					...activeAt(now),
				},
				select: { id: true },
			});
			return active ? work(tx, now) : null;
		});
	}

	return {
		start(userId, passwordHash, deviceName, digest) {
			return withAccountLock(userId, async (tx, now) => {
				const account = await tx.user.findUnique({
					where: { id: userId },
					select: { passwordHash: true },
				});
				if (account?.passwordHash !== passwordHash) return null;
				return startSession(tx, userId, deviceName, digest, now);
			});
		},
		rotate(digest, successorDigest) {
			return withActiveToken(
				digest,
				async (
					tx,
					{ userId, sessionId, absoluteExpiresAt },
					now,
					rotated,
				) => {
					if (rotated) {
						await tx.authSession.update({
							where: { id: sessionId },
							data: { revokedAt: now },
						});
						return null; // Commit replay revocation before returning a denial.
					}

					const inactiveExpiresAt = inactivityDeadline(
						now,
						absoluteExpiresAt,
					);
					await tx.refreshToken.update({
						where: { digest },
						data: { rotatedAt: now },
					});
					await tx.authSession.update({
						where: { id: sessionId },
						data: { lastActivityAt: now, inactiveExpiresAt },
					});
					await tx.refreshToken.create({
						data: {
							digest: successorDigest,
							sessionId,
							issuedAt: now,
							expiresAt: inactiveExpiresAt,
						},
					});
					return { userId, sessionId };
				},
			);
		},
		async logout(digest) {
			await withActiveToken(digest, async (tx, { sessionId }, now) => {
				// A refresh may have committed while the client was signing out.
				await tx.authSession.update({
					where: { id: sessionId },
					data: { revokedAt: now },
				});
			});
		},
		async endAll(actor) {
			const result = await withActiveActor(actor, (tx, now) =>
				tx.authSession.updateMany({
					where: { userId: actor.userId, revokedAt: null },
					data: { revokedAt: now },
				}),
			);
			return result !== null;
		},
		async end(actor, sessionId) {
			const result = await withActiveActor(actor, (tx, now) =>
				tx.authSession.updateMany({
					where: {
						id: sessionId,
						userId: actor.userId,
						...activeAt(now),
					},
					data: { revokedAt: now },
				}),
			);
			return result === null ? null : result.count === 1;
		},
		list(userId) {
			return db.authSession.findMany({
				where: { userId, ...activeAt(new Date()) },
				select: sessionFields,
				orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
			});
		},
		async findAccount({ userId, sessionId }) {
			const session = await db.authSession.findUnique({
				where: {
					id: sessionId,
					userId,
					...activeAt(new Date()),
					user: eligibleAccount,
				},
				select: {
					user: {
						select: {
							id: true,
							email: true,
							name: true,
							emailVerifiedAt: true,
							createdAt: true,
							updatedAt: true,
						},
					},
				},
			});
			const account = session?.user;
			return account?.email ? { ...account, email: account.email } : null;
		},
	};
}

export const prismaSessions = createPrismaSessions(prisma);

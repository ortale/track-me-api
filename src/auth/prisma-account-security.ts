import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import type {
	AccountSecurityRepository,
	ActionPurpose,
} from "./account-security.js";
import type { SessionIdentity, TokenDigest } from "./sessions.js";

const eligible = {
	disabledAt: null,
	email: { not: null },
	passwordHash: { not: null },
} satisfies Prisma.UserWhereInput;
const activeAccount = {
	...eligible,
	emailVerifiedAt: { not: null },
} satisfies Prisma.UserWhereInput;

function sessionFilter(actor: SessionIdentity, now: Date) {
	return {
		id: actor.sessionId,
		userId: actor.userId,
		revokedAt: null,
		inactiveExpiresAt: { gt: now },
		absoluteExpiresAt: { gt: now },
		user: activeAccount,
	} satisfies Prisma.AuthSessionWhereUniqueInput;
}

async function underUserLock(
	userId: string,
	operation: (tx: Prisma.TransactionClient, now: Date) => Promise<boolean>,
) {
	return prisma.$transaction(
		async (tx) => {
			// Session creation, rotation, revocation and account mutations share this row lock.
			const rows = await tx.$queryRaw<{ id: string }[]>`
			SELECT id FROM \`User\` WHERE id = ${userId} FOR UPDATE
		`;
			return rows.length > 0 && operation(tx, new Date());
		},
		{ isolationLevel: "ReadCommitted" },
	);
}

function actionFilter(digest: TokenDigest, purpose: ActionPurpose, now: Date) {
	return {
		digest,
		purpose,
		expiresAt: { gt: now },
		consumedAt: null,
		user: eligible,
	} satisfies Prisma.AccountActionTokenWhereUniqueInput;
}

async function consume(
	digest: TokenDigest,
	purpose: ActionPurpose,
	apply: (
		tx: Prisma.TransactionClient,
		userId: string,
		now: Date,
	) => Promise<boolean>,
) {
	const candidate = await prisma.accountActionToken.findUnique({
		where: { digest },
		select: { userId: true },
	});
	if (!candidate) return false;
	return underUserLock(candidate.userId, async (tx, now) => {
		const token = await tx.accountActionToken.findUnique({
			where: {
				...actionFilter(digest, purpose, now),
				userId: candidate.userId,
			},
			select: { userId: true },
		});
		if (!token || !(await apply(tx, token.userId, now))) return false;
		await tx.accountActionToken.updateMany({
			where: {
				userId: token.userId,
				consumedAt: null,
				...(purpose === "VERIFY_EMAIL" ? { purpose } : {}),
			},
			data: { consumedAt: now },
		});
		return true;
	});
}

async function replacePassword(
	tx: Prisma.TransactionClient,
	userId: string,
	passwordHash: string,
	now: Date,
) {
	await tx.authSession.updateMany({
		where: { userId, revokedAt: null },
		data: { revokedAt: now },
	});
	await tx.user.update({ where: { id: userId }, data: { passwordHash } });
}

async function withActor(
	actor: SessionIdentity,
	expectedHash: string,
	apply: (tx: Prisma.TransactionClient, now: Date) => Promise<void>,
) {
	return underUserLock(actor.userId, async (tx, now) => {
		const session = await tx.authSession.findUnique({
			where: {
				...sessionFilter(actor, now),
				user: { ...activeAccount, passwordHash: expectedHash },
			},
			select: { id: true },
		});
		if (!session) return false;
		await apply(tx, now);
		return true;
	});
}

export const prismaAccountSecurity: AccountSecurityRepository = {
	async issue(email, purpose, digest) {
		const user = await prisma.user.findUnique({
			where: { email },
			select: { id: true },
		});
		if (!user) return false;
		return underUserLock(user.id, async (tx, now) => {
			const account = await tx.user.findUnique({
				where: {
					id: user.id,
					...eligible,
					email,
					...(purpose === "VERIFY_EMAIL"
						? { emailVerifiedAt: null }
						: {}),
				},
				select: { id: true },
			});
			if (!account) return false;
			const recent = await tx.accountActionToken.findFirst({
				where: {
					userId: user.id,
					purpose,
					issuedAt: { gt: new Date(now.getTime() - 60_000) },
					expiresAt: { gt: now },
					consumedAt: null,
				},
				select: { issuedAt: true },
			});
			if (recent) return false;

			const lifetimeMinutes = purpose === "VERIFY_EMAIL" ? 24 * 60 : 30;
			await tx.accountActionToken.create({
				data: {
					digest,
					purpose,
					userId: user.id,
					issuedAt: now,
					expiresAt: new Date(
						now.getTime() + lifetimeMinutes * 60_000,
					),
				},
			});
			return true;
		});
	},
	async verificationPassword(digest) {
		const token = await prisma.accountActionToken.findUnique({
			where: actionFilter(digest, "VERIFY_EMAIL", new Date()),
			select: { user: { select: { passwordHash: true } } },
		});
		return token?.user.passwordHash ?? null;
	},
	verifyEmail(digest, expectedHash) {
		return consume(digest, "VERIFY_EMAIL", async (tx, userId, now) => {
			const updated = await tx.user.updateMany({
				where: {
					id: userId,
					emailVerifiedAt: null,
					passwordHash: expectedHash,
				},
				data: { emailVerifiedAt: now },
			});
			return updated.count === 1;
		});
	},
	async canResetPassword(digest) {
		const token = await prisma.accountActionToken.findUnique({
			where: actionFilter(digest, "RESET_PASSWORD", new Date()),
			select: { userId: true },
		});
		return token !== null;
	},
	resetPassword(digest, replacementHash) {
		return consume(digest, "RESET_PASSWORD", async (tx, userId, now) => {
			await replacePassword(tx, userId, replacementHash, now);
			return true;
		});
	},
	async sessionPassword(actor) {
		const session = await prisma.authSession.findUnique({
			where: sessionFilter(actor, new Date()),
			select: { user: { select: { passwordHash: true } } },
		});
		return session?.user.passwordHash ?? null;
	},
	changePassword(actor, expectedHash, replacementHash) {
		return withActor(actor, expectedHash, async (tx, now) => {
			await replacePassword(tx, actor.userId, replacementHash, now);
			await tx.accountActionToken.updateMany({
				where: { userId: actor.userId, consumedAt: null },
				data: { consumedAt: now },
			});
		});
	},
	deleteAccount(actor, expectedHash) {
		return withActor(actor, expectedHash, async (tx) => {
			await tx.user.delete({ where: { id: actor.userId } });
		});
	},
};

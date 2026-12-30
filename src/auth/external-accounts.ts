import type { PrismaClient } from "../generated/prisma/client.js";
import { startSession } from "./prisma-sessions.js";
import { refreshTokens } from "./refresh-tokens.js";
import type { SessionIdentity } from "./sessions.js";
import type { VerifyIdentity } from "./google-verifier.js";

export function externalAccounts(db: PrismaClient, verify: VerifyIdentity, sign: (id: SessionIdentity) => Promise<string>) {
	async function challenge(actor?: SessionIdentity) {
		const { token, digest } = refreshTokens.generate();
		const issuedAt = new Date();
		await db.$executeRaw`DELETE FROM IdentityChallenge WHERE expiresAt <= ${issuedAt} LIMIT 100`;
		await db.identityChallenge.create({ data: {
			digest, issuedAt, expiresAt: new Date(+issuedAt + 180000), sessionId: actor?.sessionId ?? null,
		}});
		return {nonce:token};
	}
	async function exchange(nonce:string, token:string, actor?:SessionIdentity) {
		const digest=refreshTokens.digest(nonce);
		const challenge=await db.identityChallenge.findUnique({where:{digest}});
		if (!challenge || challenge.sessionId !== (actor?.sessionId ?? null) || +challenge.expiresAt <= Date.now()) return null;
		const proof=await verify(token,nonce);
		if (!proof || proof.issuedAt < +challenge.issuedAt-5000) return null;
		const identity={provider:proof.provider,subject:Buffer.from(proof.subject)};
		// A competing first login can win the unique insert. Retry only the rolled-back transaction.
		for (let attempt=0; ;attempt++) {
			try {
				return await db.$transaction(async tx=>{
					const consumed=await tx.identityChallenge.deleteMany({where:{digest,sessionId:actor?.sessionId ?? null,expiresAt:{gt:new Date()}}});
					if (consumed.count!==1) return null;
					const linked=await tx.externalIdentity.findUnique({where:{provider_subject:identity}});
					if (actor && linked?.userId!==actor.userId) return null;
					let userId=linked?.userId;
					if (!userId) {
						if (await tx.user.findUnique({where:{email:proof.email},select:{id:true}})) {
							// A simultaneous transaction may have just linked this exact subject.
							userId=(await tx.externalIdentity.findUnique({where:{provider_subject:identity}}))?.userId;
							if (!userId) return null;
						} else {
							const user=await tx.user.create({data:{email:proof.email,emailVerifiedAt:new Date(),identities:{create:identity}}});
							userId=user.id;
						}
					}
					const rows=await tx.$queryRaw<{id:string}[]>`SELECT id FROM \`User\` WHERE id=${userId} AND disabledAt IS NULL AND emailVerifiedAt IS NOT NULL AND email IS NOT NULL FOR UPDATE`;
					if (!rows.length || !(await tx.externalIdentity.findFirst({where:{...identity,userId}}))) return null;
					const now=new Date();
					if (+challenge.expiresAt<=+now) return null;
					if (actor) {
						const current=await tx.authSession.findFirst({where:{id:actor.sessionId,userId,revokedAt:null,inactiveExpiresAt:{gt:now},absoluteExpiresAt:{gt:now}}});
						if (!current) return null;
						await tx.user.delete({where:{id:userId}});
						return {deleted:true} as const;
					}
					const refresh=refreshTokens.generate();
					const session=await startSession(tx,userId,"Android",refresh.digest,now);
					return {accessToken:await sign(session),refreshToken:refresh.token};
				},{isolationLevel:"ReadCommitted"});
			} catch (error) {
				const code=(error as {code?:string}).code;
				if (attempt>=2 || (code!=="P2002" && code!=="P2034")) throw error;
			}
		}
	}
	return {challenge,exchange};
}

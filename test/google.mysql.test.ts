import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SessionIdentity } from "../src/auth/sessions.js";

test("Google ownership, rotation and deletion on disposable TLS MySQL",async t=>{
 const url=new URL(process.env.MYSQL_TEST_DATABASE_URL!);
 assert.equal(url.hostname,"127.0.0.1");
 assert.equal(url.pathname,"/tm_2d_test");
 assert.equal(url.protocol,"mysql:");
 assert.equal(process.env.MYSQL_TEST_REQUIRE_TLS,"1");
 assert.equal(process.env.DATABASE_URL,url.href);
 const {prisma:db}=await import("../src/lib/prisma.js");
 const {externalAccounts}=await import("../src/auth/external-accounts.js");
 const {refreshTokens}=await import("../src/auth/refresh-tokens.js");
 const {prismaSessions:sessions}=await import("../src/auth/prisma-sessions.js");
 const seed=randomUUID();
 const email=seed+"@example.org";
 const actors:SessionIdentity[]=[];
 const service=externalAccounts(db,async subject=>({provider:"google",subject,email,issuedAt:Date.now()}),
 async actor=>{actors.push(actor);return actor.sessionId;});
 const signIn=async (subject=seed as string)=>service.exchange((await service.challenge()).nonce,subject);
 try {
  await t.test("first login race creates one owner and two sessions",async()=>{
   const pair=await Promise.all([signIn(),signIn()]);
   assert.ok(pair.every(x=>x?.accessToken));
   assert.equal(actors.length,2);
   assert.equal(actors[0]!.userId,actors[1]!.userId);
   assert.notEqual(actors[0]!.sessionId,actors[1]!.sessionId);
   assert.equal((await db.user.findUniqueOrThrow({where:{email}})).passwordHash,null);
  });
  const actor=actors[0]!;
  await t.test("single-use proof, refresh replay and logout",async()=>{
   const {nonce}=await service.challenge();
   const results=await Promise.all([service.exchange(nonce,seed),service.exchange(nonce,seed)]);
   assert.equal(results.filter(Boolean).length,1);
   const digest=refreshTokens.digest(results.find(x=>x?.refreshToken)!.refreshToken!);
   const next=refreshTokens.generate().digest;
   assert.ok(await sessions.rotate(digest,next));
   assert.equal(await sessions.rotate(digest,refreshTokens.generate().digest),null);
   assert.equal(await sessions.rotate(next,refreshTokens.generate().digest),null);
   const login=await signIn();
   const last=actors[actors.length-1]!;
   await sessions.logout(refreshTokens.digest(login!.refreshToken!));
   assert.equal(await sessions.findAccount(last),null);
   assert.ok(await sessions.findAccount(actor));
  });
  await t.test("different subject, disabled account and stale nonce denied",async()=>{
   assert.equal(await signIn("other-"+seed),null);
   const nonce=(await service.challenge()).nonce;
   await db.identityChallenge.update({where:{digest:refreshTokens.digest(nonce)},data:{expiresAt:new Date(0)}});
   assert.equal(await service.exchange(nonce,seed),null);
   await db.user.update({where:{email},data:{disabledAt:new Date()}});
   assert.equal(await signIn(),null);
   assert.equal(await sessions.findAccount(actor),null);
   await db.user.update({where:{email},data:{disabledAt:null}});
  });
  await t.test("deletion requires matching subject and current session, cascades",async()=>{
   const wrong=await service.challenge(actor);
   assert.equal(await service.exchange(wrong.nonce,"other-"+seed,actor),null);
   const fresh=await service.challenge(actor);
   assert.equal(await service.exchange(fresh.nonce,seed,actors[1]!),null);
   assert.equal(await service.exchange(fresh.nonce,seed),null);
   assert.deepEqual(await service.exchange(fresh.nonce,seed,actor),{deleted:true});
   assert.equal(await db.authSession.count({where:{userId:actor.userId}}),0);
   assert.equal(await db.externalIdentity.count({where:{userId:actor.userId}}),0);
   assert.equal(await db.user.count({where:{email}}),0);
  });
  await t.test("no password account linking on matching email",async()=>{
   const user=await db.user.create({data:{email,passwordHash:"synthetic",emailVerifiedAt:new Date()}});
   assert.equal(await signIn(),null);
   assert.equal(await db.externalIdentity.count({where:{userId:user.id}}),0);
  });
 } finally {
  await db.user.deleteMany({where:{email}});
  await db.$disconnect();
 }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { googleVerifier } from "../src/auth/google-verifier.js";

test("Google ID proof", async t => {
 const trusted = await generateKeyPair("RS256");
 const other = await generateKeyPair("RS256");
 const verify = googleVerifier("web", ["android"], async () => trusted.publicKey);
 const now = Math.floor(Date.now()/1000);
 const claims = {iss:"https://accounts.google.com",aud:"web",azp:"android",sub:"1234",
   email:"Test@example.org",email_verified:true,nonce:"one",iat:now,exp:now+3600};
 const token = (changes:Record<string, unknown>, key=trusted.privateKey) =>
    new SignJWT({...claims,...changes}).setProtectedHeader({alg:"RS256"}).sign(key);
 assert.deepEqual(await verify(await token({}),"one"),{provider:"google",subject:"1234",email:"test@example.org",issuedAt:now*1000});
 await t.test("reject unknown signing key",async()=>assert.equal(await verify(await token({},other.privateKey),"one"),null));
 for(const [name, changes] of Object.entries({
   issuer:{iss:"https://evil.invalid"}, audience:{aud:"other"},presenter:{azp:"unknown"},
   expired:{exp:now-1},stale:{iat:now-300},future:{iat:now+60},early:{nbf:now+120},
   missing:{nonce:undefined},mismatch:{nonce:"two"},emptySubject:{sub:""},
   unverified:{email_verified:false},malformed:{email:"bad"},multiAudience:{aud:["web","another"]}
 })) await t.test(name, async()=>assert.equal(await verify(await token(changes),"one"),null));
});

import type {
	RefreshTokenCodec,
	SessionIdentity,
	TokenDigest,
} from "./sessions.js";

export type ActionPurpose = "VERIFY_EMAIL" | "RESET_PASSWORD";

export interface AccountSecurityRepository {
	issue(
		email: string,
		purpose: ActionPurpose,
		digest: TokenDigest,
	): Promise<boolean>;
	verificationPassword(digest: TokenDigest): Promise<string | null>;
	verifyEmail(digest: TokenDigest, expectedHash: string): Promise<boolean>;
	canResetPassword(digest: TokenDigest): Promise<boolean>;
	resetPassword(
		digest: TokenDigest,
		replacementHash: string,
	): Promise<boolean>;
	sessionPassword(actor: SessionIdentity): Promise<string | null>;
	changePassword(
		actor: SessionIdentity,
		expectedHash: string,
		replacementHash: string,
	): Promise<boolean>;
	deleteAccount(
		actor: SessionIdentity,
		expectedHash: string,
	): Promise<boolean>;
}

export type AccountEmailSender = (
	email: string,
	purpose: ActionPurpose,
	token: string,
) => Promise<void>;

export function createAccountSecurity(
	repository: AccountSecurityRepository,
	passwords: {
		hash(password: string): Promise<string>;
		verify(password: string, hash: string | null): Promise<boolean>;
	},
	tokens: RefreshTokenCodec,
	send: AccountEmailSender,
) {
	return {
		async request(email: string, purpose: ActionPurpose) {
			const { token, digest } = tokens.generate();
			if (await repository.issue(email, purpose, digest)) {
				// Provider latency and delivery failures stay out of public responses.
				void send(email, purpose, token).catch(() => {
					console.warn("Account email delivery failed");
				});
			}
		},
		async verifyEmail(token: string, password: string) {
			const digest = tokens.digest(token);
			const hash = await repository.verificationPassword(digest);
			const valid = await passwords.verify(password, hash);
			return hash && valid ? repository.verifyEmail(digest, hash) : false;
		},
		async resetPassword(token: string, replacement: string) {
			const digest = tokens.digest(token);
			// A random or expired token should not compete for Argon2 capacity.
			if (!(await repository.canResetPassword(digest))) return false;
			return repository.resetPassword(
				digest,
				await passwords.hash(replacement),
			);
		},
		async changePassword(
			actor: SessionIdentity,
			current: string,
			replacement: string,
		) {
			const hash = await repository.sessionPassword(actor);
			const valid = await passwords.verify(current, hash);
			if (!hash || !valid) return "denied";
			if (await passwords.verify(replacement, hash)) return "unchanged";
			return (await repository.changePassword(
				actor,
				hash,
				await passwords.hash(replacement),
			))
				? "changed"
				: "denied";
		},
		async deleteAccount(actor: SessionIdentity, password: string) {
			const hash = await repository.sessionPassword(actor);
			const valid = await passwords.verify(password, hash);
			return hash && valid
				? repository.deleteAccount(actor, hash)
				: false;
		},
	};
}

import type {
	DeviceSession,
	RefreshTokenCodec,
	SessionIdentity,
	TokenDigest,
} from "./sessions.js";

export interface Account {
	id: string;
	email: string;
	name: string | null;
	emailVerifiedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

export interface AccountRepository {
	create(email: string, passwordHash: string): Promise<boolean>;
	findCredentials(
		email: string,
	): Promise<{ id: string; passwordHash: string | null } | null>;
}

export interface SessionRepository {
	start(
		userId: string,
		passwordHash: string,
		deviceName: string | undefined,
		digest: TokenDigest,
	): Promise<SessionIdentity | null>;
	rotate(
		digest: TokenDigest,
		successorDigest: TokenDigest,
	): Promise<SessionIdentity | null>;
	logout(digest: TokenDigest): Promise<void>;
	endAll(actor: SessionIdentity): Promise<boolean>;
	end(actor: SessionIdentity, sessionId: string): Promise<boolean | null>;
	list(userId: string): Promise<DeviceSession[]>;
	findAccount(identity: SessionIdentity): Promise<Account | null>;
}

interface PasswordHasher {
	hash(password: string): Promise<string>;
	verify(password: string, passwordHash: string | null): Promise<boolean>;
}

interface AccessTokenSigner {
	sign(identity: SessionIdentity): Promise<string>;
}

export function createAuthUseCases(
	accounts: AccountRepository,
	passwords: PasswordHasher,
	tokens: AccessTokenSigner,
	sessions: SessionRepository,
	refreshTokens: RefreshTokenCodec,
) {
	async function issue(identity: SessionIdentity, refreshToken: string) {
		return { accessToken: await tokens.sign(identity), refreshToken };
	}

	return {
		async register(email: string, password: string) {
			const passwordHash = await passwords.hash(password);
			return accounts.create(email, passwordHash);
		},
		async login(email: string, password: string, deviceName?: string) {
			const credentials = await accounts.findCredentials(email);
			const valid = await passwords.verify(
				password,
				credentials?.passwordHash ?? null,
			);
			if (!credentials?.passwordHash || !valid) return null;

			const { token, digest } = refreshTokens.generate();
			const session = await sessions.start(
				credentials.id,
				credentials.passwordHash,
				deviceName,
				digest,
			);
			return session ? issue(session, token) : null;
		},
		async refresh(refreshToken: string) {
			const successor = refreshTokens.generate();
			const session = await sessions.rotate(
				refreshTokens.digest(refreshToken),
				successor.digest,
			);
			return session ? issue(session, successor.token) : null;
		},
		logout: (token: string) => sessions.logout(refreshTokens.digest(token)),
		logoutAll: (actor: SessionIdentity) => sessions.endAll(actor),
		listSessions: (userId: string) => sessions.list(userId),
		revokeSession: (actor: SessionIdentity, sessionId: string) =>
			sessions.end(actor, sessionId),
		me: (identity: SessionIdentity) => sessions.findAccount(identity),
	};
}

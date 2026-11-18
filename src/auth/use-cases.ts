export interface Account {
	id: string;
	email: string;
	name: string | null;
	emailVerifiedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

export interface AccountRepository {
	create(email: string, passwordHash: string): Promise<void>;
	findCredentials(
		email: string,
	): Promise<{ id: string; passwordHash: string | null } | null>;
	findAccount(id: string): Promise<Account | null>;
}

interface PasswordHasher {
	hash(password: string): Promise<string>;
	verify(password: string, passwordHash: string | null): Promise<boolean>;
}

interface AccessTokenSigner {
	sign(userId: string): Promise<string>;
}

export function createAuthUseCases(
	accounts: AccountRepository,
	passwords: PasswordHasher,
	tokens: AccessTokenSigner,
) {
	return {
		async register(email: string, password: string) {
			const passwordHash = await passwords.hash(password);
			await accounts.create(email, passwordHash);
		},
		async login(email: string, password: string) {
			const credentials = await accounts.findCredentials(email);
			const valid = await passwords.verify(
				password,
				credentials?.passwordHash ?? null,
			);
			return credentials && valid ? tokens.sign(credentials.id) : null;
		},
		me: (userId: string) => accounts.findAccount(userId),
	};
}

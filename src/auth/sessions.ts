const dayMs = 24 * 60 * 60 * 1000;
export const absoluteSessionLifetimeMs = 90 * dayMs;

export function inactivityDeadline(now: Date, absoluteDeadline: Date) {
	return new Date(
		Math.min(now.getTime() + 30 * dayMs, absoluteDeadline.getTime()),
	);
}

export interface SessionIdentity {
	userId: string;
	sessionId: string;
}

export interface DeviceSession {
	id: string;
	deviceName: string | null;
	createdAt: Date;
	lastActivityAt: Date;
	inactiveExpiresAt: Date;
	absoluteExpiresAt: Date;
}

export type TokenDigest = Uint8Array<ArrayBuffer>;

export interface RefreshTokenCodec {
	generate(): { token: string; digest: TokenDigest };
	digest(token: string): TokenDigest;
}

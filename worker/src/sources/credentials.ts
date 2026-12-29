import type { Env } from '../types';
import { AppError, assert } from '../errors';
import { decrypt, encrypt, masterKeys } from '../auth/crypto';
import { boundedJson, retryAfter } from './http';

export type MicrosoftResource = 'graph' | 'imap';
export interface MicrosoftCredentials {
	email: string;
	password: string;
	clientId: string;
	refreshToken: string;
	tokens?: Partial<Record<MicrosoftResource, { value: string; expires: number }>>;
}
interface CredentialRow {
	encrypted: string;
	version: number;
	lease_owner: string | null;
	lease_until: number | null;
	retry_after: number | null;
}
export async function readCredentials(env: Env, id: string): Promise<MicrosoftCredentials> {
	const row = await env.DB.prepare('SELECT encrypted FROM vv_credentials WHERE id=?')
		.bind(id)
		.first<{ encrypted: string }>();
	assert(row, 'credential_missing', '凭据不存在', 409);
	return JSON.parse(await decrypt(row.encrypted, masterKeys(env), `credential:${id}`));
}
export async function invalidateMicrosoftToken(
	env: Env,
	id: string,
	resource: MicrosoftResource,
	rejectedToken: string
) {
	const row = await env.DB.prepare('SELECT encrypted,version FROM vv_credentials WHERE id=?')
		.bind(id)
		.first<{ encrypted: string; version: number }>();
	if (!row) return;
	const credentials: MicrosoftCredentials = JSON.parse(
		await decrypt(row.encrypted, masterKeys(env), `credential:${id}`)
	);
	if (credentials.tokens?.[resource]?.value !== rejectedToken) return;
	delete credentials.tokens[resource];
	await env.DB.prepare(
		`UPDATE vv_credentials SET encrypted=?,version=version+1 WHERE id=? AND version=?
    AND (lease_until IS NULL OR lease_until<?)`
	)
		.bind(await encrypt(JSON.stringify(credentials), env.MASTER_KEY, `credential:${id}`), id, row.version, Date.now())
		.run();
}
// Another writer won the row (cached-token invalidation, or a takeover after our
// lease expired). Microsoft may already have retired the refresh token we used,
// so persist the rotated one unless that writer has itself rotated it.
async function keepRotatedRefreshToken(
	env: Env,
	id: string,
	used: string,
	rotated: string,
	resource: MicrosoftResource,
	token: { value: string; expires: number }
) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const row = await env.DB.prepare('SELECT encrypted,version FROM vv_credentials WHERE id=?')
			.bind(id)
			.first<{ encrypted: string; version: number }>();
		if (!row) return;
		const latest: MicrosoftCredentials = JSON.parse(await decrypt(row.encrypted, masterKeys(env), `credential:${id}`));
		if (latest.refreshToken !== used) return; // The other writer rotated it; theirs is newer.
		latest.refreshToken = rotated;
		latest.tokens = { ...latest.tokens, [resource]: token };
		const updated = await env.DB.prepare('UPDATE vv_credentials SET encrypted=?,version=version+1 WHERE id=? AND version=?')
			.bind(await encrypt(JSON.stringify(latest), env.MASTER_KEY, `credential:${id}`), id, row.version)
			.run();
		if (updated.meta.changes === 1) return;
	}
}
export async function microsoftTokenMeta(
	env: Env,
	id: string,
	resource: MicrosoftResource,
	requestDeadline = Date.now() + 20_000
): Promise<{ token: string; cached: boolean }> {
	const owner = crypto.randomUUID(),
		deadline = Math.min(requestDeadline, Date.now() + 20_000);
	assert(deadline > Date.now(), 'upstream_timeout', '取件时间预算已耗尽', 504);
	let version = 0,
		current: MicrosoftCredentials | undefined,
		waitMs = 150;
	do {
		const row = await env.DB.prepare(
			'SELECT encrypted,version,lease_owner,lease_until,retry_after FROM vv_credentials WHERE id=?'
		)
			.bind(id)
			.first<CredentialRow>();
		assert(row, 'credential_missing', '凭据不存在', 409);
		current = JSON.parse(await decrypt(row.encrypted, masterKeys(env), `credential:${id}`));
		const cached = current!.tokens?.[resource];
		if (cached && cached.expires > Date.now() + 60_000) return { token: cached.value, cached: true };
		assert(!row.retry_after || row.retry_after <= Date.now(), 'upstream_rate_limited', '微软授权服务正在等待退避', 503);
		const acquired = await env.DB.prepare(
			`UPDATE vv_credentials SET lease_owner=?,lease_until=?
      WHERE id=? AND version=? AND (lease_until IS NULL OR lease_until<?) RETURNING version`
		)
			.bind(owner, Date.now() + 30_000, id, row.version, Date.now())
			.first<{ version: number }>();
		if (acquired) {
			version = acquired.version;
			break;
		}
		await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, Math.max(1, deadline - Date.now()))));
		waitMs = Math.min(1000, Math.round(waitMs * 1.8));
	} while (Date.now() < deadline);
	assert(version && current, 'refresh_busy', '凭据正在刷新，请稍后重试', 503);
	let leaseReleased = false;
	try {
		let response: Response;
		try {
			response = await fetch('https://login.microsoftonline.com/consumers/oauth2/v2.0/token', {
				method: 'POST',
				redirect: 'manual',
				signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, deadline - Date.now()))),
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					client_id: current.clientId,
					grant_type: 'refresh_token',
					refresh_token: current.refreshToken,
					scope:
						resource === 'graph'
							? 'https://graph.microsoft.com/.default offline_access'
							: 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access'
				})
			});
		} catch {
			throw new AppError('upstream_network', '微软授权服务连接失败', 502);
		}
		assert(response.status < 300 || response.status >= 400, 'upstream_redirect', '微软授权服务返回不允许的重定向', 502);
		let data: { error?: string; access_token?: string; refresh_token?: string; expires_in?: number };
		if (response.status === 429) {
			void response.body?.cancel().catch(() => {});
			const retryAt = retryAfter(response.headers.get('Retry-After'));
			await env.DB.prepare('UPDATE vv_credentials SET retry_after=? WHERE id=? AND lease_owner=? AND (retry_after IS NULL OR retry_after<?)')
				.bind(retryAt, id, owner, retryAt)
				.run();
			throw new AppError('upstream_rate_limited', '微软授权服务限流，请稍后重试', 503);
		}
		data = await boundedJson(response, 256 * 1024, deadline);
		if (!response.ok) {
			if (data.error === 'invalid_grant') {
				const latestRow = await env.DB.prepare('SELECT encrypted,version FROM vv_credentials WHERE id=?')
					.bind(id)
					.first<{ encrypted: string; version: number }>();
				if (latestRow && latestRow.version !== version) {
					const latest: MicrosoftCredentials = JSON.parse(await decrypt(latestRow.encrypted, masterKeys(env), `credential:${id}`));
					const freshCached = latest.tokens?.[resource];
					if (freshCached && freshCached.expires > Date.now() + 60_000) {
						return { token: freshCached.value, cached: true };
					}
					if (latest.refreshToken !== current.refreshToken) {
						throw new AppError('refresh_busy', '凭据正在更新，请稍后重试', 503);
					}
				}
			}
			throw new AppError(
				data.error === 'invalid_grant'
					? 'authorization_expired'
					: data.error === 'invalid_scope'
						? 'permission_denied'
						: 'upstream_authorization',
				'微软授权失败，请重新验证账号授权范围',
				502
			);
		}
		assert(
			typeof data.access_token === 'string' && data.access_token,
			'upstream_invalid_response',
			'授权响应缺少 access token',
			502
		);
		const usedRefresh = current.refreshToken,
			rotated = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null;
		const token = { value: data.access_token, expires: Date.now() + Math.max(0, Number(data.expires_in || 0)) * 1000 };
		if (rotated) current.refreshToken = rotated;
		current.tokens = { ...current.tokens, [resource]: token };
		// Owner + version alone prove nobody else wrote: taking over an expired
		// lease rewrites lease_owner. Requiring an unexpired lease here would drop a
		// rotated refresh token whenever a slow token request outlived the lease.
		const changed = await env.DB.prepare(
			`UPDATE vv_credentials SET encrypted=?,version=version+1,lease_owner=NULL,lease_until=NULL,retry_after=NULL
      WHERE id=? AND version=? AND lease_owner=? RETURNING version`
		)
			.bind(await encrypt(JSON.stringify(current), env.MASTER_KEY, `credential:${id}`), id, version, owner)
			.first();
		leaseReleased = Boolean(changed);
		if (!changed && rotated) await keepRotatedRefreshToken(env, id, usedRefresh, rotated, resource, token);
		// The access token is valid either way; never discard it after a lost race.
		return { token: data.access_token, cached: false };
	} finally {
		if (!leaseReleased) {
			await env.DB.prepare('UPDATE vv_credentials SET lease_owner=NULL,lease_until=NULL WHERE id=? AND lease_owner=?')
				.bind(id, owner)
				.run()
				.catch(() => {});
		}
	}
}
export async function microsoftToken(
	env: Env,
	id: string,
	resource: MicrosoftResource,
	requestDeadline = Date.now() + 20_000
): Promise<string> {
	return (await microsoftTokenMeta(env, id, resource, requestDeadline)).token;
}

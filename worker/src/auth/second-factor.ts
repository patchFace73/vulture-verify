import * as OTPAuth from 'otpauth';
import type { Env } from '../types';
import { assert } from '../errors';
import { decrypt, sha256, masterKeys } from './crypto';

export async function verifySecondFactor(
  env: Env,
  encrypted: string | null,
  code?: string,
  recoveryCode?: string,
  failureStatus: 401 | 403 = 401,
  failureCode?: string
) {
  if (!encrypted) return;
  if (recoveryCode !== undefined) assert(typeof recoveryCode === 'string' && recoveryCode.length <= 256, 'invalid_input', '恢复码格式无效');
  if (typeof recoveryCode === 'string' && recoveryCode.length > 0) {
    const used = await env.DB.prepare('UPDATE vv_recovery_codes SET used_at=? WHERE hash=? AND used_at IS NULL RETURNING hash')
      .bind(Date.now(), await sha256(recoveryCode)).first();
    assert(used, failureCode ?? 'invalid_credentials', '第二因素验证失败', failureStatus);
    return;
  }
  assert(typeof code === 'string' && /^\d{6}$/.test(code), failureCode ?? 'second_factor_required', '请输入登录动态码或恢复码', failureStatus);
  const secret = await decrypt(encrypted, masterKeys(env), 'owner:login-totp');
  const totp = new OTPAuth.TOTP({ secret, algorithm: 'SHA1', digits: 6, period: 30 });
  const now = Date.now(), delta = totp.validate({ token: code, timestamp: now, window: 1 });
  assert(delta !== null, failureCode ?? 'invalid_credentials', '第二因素验证失败', failureStatus);
  const step = Math.floor(now / 30000) + delta;
  const result = await env.DB.prepare('UPDATE vv_owner SET last_totp_step=? WHERE id=1 AND (last_totp_step IS NULL OR last_totp_step<?) RETURNING id').bind(step, step).first();
  assert(result, failureCode ?? 'invalid_credentials', '此动态码已使用，请等待下一码', failureStatus);
}

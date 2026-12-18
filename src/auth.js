// 密码散列与会话令牌：只用 node:crypto，不引第三方库
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

const KEYLEN = 64;

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, KEYLEN).toString('hex');
  return 'scrypt$' + salt + '$' + hash;
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const expected = Buffer.from(parts[2], 'hex');
  const actual = scryptSync(password, parts[1], KEYLEN);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function newSessionToken() {
  return randomBytes(32).toString('hex');
}

// 库里只存令牌的 sha256，数据库文件被拷走也换不出可用会话
export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';
import type { Db } from './db.js';
import { HttpError } from './errors.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export interface User { id: string; email: string; name: string; role: 'fan' | 'admin' }
declare global { namespace Express { interface Request { user?: User } } }

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}

const DUMMY = hashPassword('no such user');
const session = (user: User) => ({ token: jwt.sign({ sub: user.id }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '7d' }), user });

/** Any `role` a client sends is ignored: signing up always makes a fan. */
export async function signup(db: Db, input: { email: string; password: string; name: string }) {
  const rows = await db.query<User>(
    `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
     ON CONFLICT (email) DO NOTHING RETURNING id, email, name, role`,
    [input.email, input.name, await hashPassword(input.password)],
  );
  if (!rows[0]) throw new HttpError(409, 'email_taken', 'An account with this email already exists. Log in instead.');
  return session(rows[0]);
}

export async function login(db: Db, input: { email: string; password: string }) {
  const [row] = await db.query('SELECT id, email, name, role, password_hash FROM users WHERE email = $1', [input.email]);
  // Hash even when the email is unknown, so response time does not reveal who has an account.
  const ok = await verifyPassword(input.password, row?.password_hash ?? (await DUMMY));
  if (!row || !ok) throw new HttpError(401, 'bad_credentials', 'Email or password is wrong.');
  const { password_hash: _, ...user } = row;
  return session(user);
}

/** The admin account comes from the environment, never from the public API. */
export async function seedAdmin(db: Db) {
  if (!config.adminEmail || !config.adminPassword) return;
  await db.query(
    `INSERT INTO users (email, name, password_hash, role) VALUES ($1, 'Admin', $2, 'admin')
     ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
  );
}

/** Reads the user, and so the role, from the database on every call: a demoted admin loses access at once. */
export const identify = (db: Db) => async (req: Request, _res: Response, next: NextFunction) => {
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
  if (token) {
    let sub: string;
    try {
      sub = String((jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload).sub);
    } catch {
      throw new HttpError(401, 'bad_token', 'Your session has expired. Log in again.');
    }
    [req.user] = await db.query<User>('SELECT id, email, name, role FROM users WHERE id = $1', [sub]);
    if (!req.user) throw new HttpError(401, 'bad_token', 'Your session has expired. Log in again.');
  }
  next();
};

export const requireUser = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) throw new HttpError(401, 'login_required', 'Log in to do this.');
  next();
};
export const requireAdmin = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) throw new HttpError(401, 'login_required', 'Log in to do this.');
  if (req.user.role !== 'admin') throw new HttpError(403, 'admin_only', 'Only an admin can do this.');
  next();
};

// Teacher authentication endpoints. Owned by the Lead.
import { readJson, json, noContent, badRequest, unauthorized, forbidden, conflict, rateLimited, assertSameOrigin, clientIp } from '../lib/http.js';
import { config } from '../config.js';
import { now, one, run } from '../db.js';
import {
  createSession,
  createUser,
  destroySession,
  hashPassword,
  publicUser,
  requireUser,
  verifyPassword,
} from '../lib/auth.js';
import {
  createStudentSession,
  destroyStudentSession,
  findStudentByUsername,
  findStudentsByName,
  studentPublic,
  usernameBase,
} from '../lib/students.js';

// In-memory login throttle: 10 failures per 15 minutes per IP.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
const failures = new Map(); // ip -> { count, resetAt }

function bumpFailure(ip) {
  const entry = failures.get(ip);
  const nowMs = Date.now();
  if (!entry || entry.resetAt < nowMs) {
    failures.set(ip, { count: 1, resetAt: nowMs + WINDOW_MS });
    return;
  }
  entry.count += 1;
}

function assertNotThrottled(ip) {
  const entry = failures.get(ip);
  if (!entry) return;
  if (entry.resetAt < Date.now()) {
    failures.delete(ip);
    return;
  }
  if (entry.count >= MAX_FAILURES) throw rateLimited();
}

function clearFailures(ip) {
  failures.delete(ip);
}

export function register(router) {
  router.post('/api/auth/login', async (req, res) => {
    assertSameOrigin(req);
    const ip = clientIp(req, config.trustProxy);
    assertNotThrottled(ip);

    const body = await readJson(req, 16 * 1024);
    let email = String(body.email || '').trim();
    const password = String(body.password || '');
    // Demo mode: the pre-configured account may be entered as bare "admin".
    if (config.demoMode && email && !email.includes('@')) email = `${email}@schule.local`;
    if (!email || !password) throw badRequest('missing_credentials', 'Email and password are required');

    const row = one('SELECT * FROM users WHERE email = ?', email);
    if (!row || !verifyPassword(password, row.password_hash)) {
      bumpFailure(ip);
      throw unauthorized('invalid_credentials');
    }
    if (row.approved === 0) {
      // Self sign-up: account exists but an admin has not unlocked it yet.
      throw forbidden('pending_approval', 'This account is waiting for approval by an administrator');
    }
    if (row.disabled) {
      bumpFailure(ip);
      throw unauthorized('invalid_credentials');
    }

    clearFailures(ip);
    run('UPDATE users SET last_login_at = ? WHERE id = ?', now(), row.id);
    createSession(req, res, row);
    json(res, 200, { user: publicUser({ ...row, last_login_at: now() }) });
  });

  router.post('/api/auth/logout', async (req, res) => {
    assertSameOrigin(req);
    destroySession(req, res);
    noContent(res);
  });

  // -------------------------------------------------------------------------
  // Self sign-up (teacher): creates a DISABLED, UNAPPROVED account — an admin
  // must unlock it (Admin → users → approve) before login works.
  // -------------------------------------------------------------------------
  const signupWindows = new Map(); // ip -> { count, resetAt }
  router.post('/api/auth/signup', async (req, res) => {
    assertSameOrigin(req);
    const ip = clientIp(req, config.trustProxy) || 'unknown';
    const nowMs = Date.now();
    const entry = signupWindows.get(ip);
    if (!entry || entry.resetAt < nowMs) signupWindows.set(ip, { count: 1, resetAt: nowMs + 60 * 60 * 1000 });
    else if (entry.count >= 5) throw rateLimited();
    else entry.count += 1;

    const body = await readJson(req, 16 * 1024);
    let user;
    try {
      user = createUser({
        email: body.email,
        name: body.name,
        role: 'teacher',
        password: body.password,
        locale: body.locale === 'en' ? 'en' : 'de',
        approved: false,
        disabled: true,
      });
    } catch (error) {
      const code = error && error.message ? error.message : 'invalid_request';
      if (code === 'email_exists') throw conflict('email_exists', 'A user with this email already exists');
      const messages = {
        invalid_email: 'Email is not valid',
        invalid_name: 'Name must be 2-120 characters',
        weak_password: 'Password must be at least 10 characters',
      };
      if (messages[code]) throw badRequest(code, messages[code]);
      throw error;
    }
    json(res, 201, { pending: true, user });
  });

  // -------------------------------------------------------------------------
  // Student (roster) login — username (slug) OR full name ("Sabrina Messner")
  // plus the generated password. Names are not unique across classes, so the
  // password disambiguates duplicate names.
  // -------------------------------------------------------------------------
  router.post('/api/auth/student-login', async (req, res) => {
    assertSameOrigin(req);
    const ip = clientIp(req, config.trustProxy);
    assertNotThrottled(ip);

    const body = await readJson(req, 16 * 1024);
    const input = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!input || !password) throw badRequest('missing_credentials', 'Username and password are required');

    let row = findStudentByUsername(input.toLowerCase());
    if (!row) {
      // Fall back to the full name, or to the slug of a typed name.
      const candidates = findStudentsByName(input);
      const bySlug = usernameBase(input);
      if (bySlug !== input.toLowerCase()) {
        const slugRow = findStudentByUsername(bySlug);
        if (slugRow && !candidates.includes(slugRow)) candidates.push(slugRow);
      }
      row = candidates.find((candidate) => verifyPassword(password, candidate.password_hash)) || null;
    }
    if (!row || !verifyPassword(password, row.password_hash)) {
      bumpFailure(ip);
      throw unauthorized('invalid_credentials');
    }
    clearFailures(ip);
    run('UPDATE students SET last_login_at = ? WHERE id = ?', now(), row.id);
    createStudentSession(req, res, row);
    json(res, 200, { student: studentPublic({ ...row, last_login_at: now() }) });
  });

  router.post('/api/auth/student-logout', async (req, res) => {
    assertSameOrigin(req);
    destroyStudentSession(req, res);
    noContent(res);
  });

  router.get('/api/me', async (req, res) => {
    const user = requireUser(req);
    json(res, 200, { user });
  });

  router.patch('/api/me', async (req, res) => {
    assertSameOrigin(req);
    const user = requireUser(req);
    const body = await readJson(req, 64 * 1024);
    const updates = {};

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (name.length < 2 || name.length > 120) throw badRequest('invalid_name', 'Name must be 2-120 characters');
      updates.name = name;
    }
    if (body.locale !== undefined) {
      const locale = body.locale === 'en' ? 'en' : 'de';
      updates.locale = locale;
    }
    if (body.password !== undefined) {
      const current = String(body.currentPassword || '');
      const next = String(body.password || '');
      const row = one('SELECT * FROM users WHERE id = ?', user.id);
      if (!row || !verifyPassword(current, row.password_hash)) {
        throw unauthorized('invalid_current_password');
      }
      if (next.length < 10) throw badRequest('weak_password', 'Password must be at least 10 characters');
      updates.password_hash = hashPassword(next);
    }

    const fields = [];
    const values = [];
    for (const [key, value] of Object.entries(updates)) {
      fields.push(`${key} = ?`);
      values.push(value);
    }
    if (fields.length > 0) {
      run(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, ...values, user.id);
    }
    json(res, 200, { user: publicUser(one('SELECT * FROM users WHERE id = ?', user.id)) });
  });
}

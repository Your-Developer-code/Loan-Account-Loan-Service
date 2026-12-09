const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { ValidationError, UnauthorizedError, ForbiddenError } = require('../errors');

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function getJwtSecret() {
  const configured = process.env.JWT_SECRET;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return configured.trim();
  }
  return EPHEMERAL_FALLBACK_SECRET;
}

async function login({ username, password }) {
  if (typeof username !== 'string' || !username.trim()) {
    throw new ValidationError('username is required');
  }
  if (typeof password !== 'string' || !password) {
    throw new ValidationError('password is required');
  }

  const res = await pool.query(
    'SELECT id, username, password_hash, role FROM users WHERE username = $1',
    [username.trim()]
  );
  if (res.rows.length === 0) {
    throw new UnauthorizedError('Invalid username or password', 'invalid_credentials');
  }

  const user = res.rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw new UnauthorizedError('Invalid username or password', 'invalid_credentials');
  }

  const token = jwt.sign(
    {
      sub: user.id.toString(),
      username: user.username,
      role: user.role,
    },
    getJwtSecret(),
    { expiresIn: '8h' }
  );

  return {
    token,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
    },
  };
}

function authenticate(req, _res, next) {
  const header = req.get('Authorization');
  if (!header || !header.startsWith('Bearer ')) {
    return next(new UnauthorizedError('Missing or invalid Authorization header'));
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return next(new UnauthorizedError('Missing bearer token'));
  }

  try {
    const payload = jwt.verify(token, getJwtSecret());
    req.user = {
      id: BigInt(payload.sub),
      username: payload.username,
      role: payload.role,
    };
    return next();
  } catch (_) {
    return next(new UnauthorizedError('Invalid or expired token'));
  }
}

function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new UnauthorizedError('Authentication required'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new ForbiddenError(
          `Role "${req.user.role}" is not permitted to perform this action`,
          'insufficient_role'
        )
      );
    }
    return next();
  };
}

module.exports = {
  login,
  authenticate,
  requireRole,
};

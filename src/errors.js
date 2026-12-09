const { ValidationError } = require('./money');

class AppError extends Error {
  constructor(message, status, reason = null) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.reason = reason;
  }
}

class UnauthorizedError extends AppError {
  constructor(message = 'Unauthorized', reason = 'unauthorized') {
    super(message, 401, reason);
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', reason = 'forbidden') {
    super(message, 403, reason);
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Not found', reason = 'not_found') {
    super(message, 404, reason);
  }
}

class ConflictError extends AppError {
  constructor(message = 'Conflict', reason = 'conflict') {
    super(message, 409, reason);
  }
}

class UnprocessableError extends AppError {
  constructor(message = 'Unprocessable entity', reason = 'unprocessable') {
    super(message, 422, reason);
  }
}

module.exports = {
  AppError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  UnprocessableError,
};

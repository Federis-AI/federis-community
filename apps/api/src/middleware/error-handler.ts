import type { FastifyError, FastifyRequest, FastifyReply } from 'fastify';
import {
  getSecurityLogger,
  logAuthenticationFailure,
  logAuthorizationFailure,
  logValidationError,
  logSystemError,
  generateCorrelationId,
  extractRequestMetadata,
} from './security-logger.js';

/**
 * Standard error response format
 */
export interface ErrorResponse {
  productName: string;
  error: string;
  code: string;
  correlationId: string;
  timestamp: string;
  details?: Record<string, unknown>;
}

/**
 * Custom error class for application errors
 */
export class ApplicationError extends Error {
  constructor(
    message: string,
    public statusCode: number = 500,
    public code: string = 'INTERNAL_ERROR',
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApplicationError';
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * Authentication error
 */
export class AuthenticationError extends ApplicationError {
  constructor(message: string = 'Authentication failed', details?: Record<string, unknown>) {
    super(message, 401, 'AUTHENTICATION_FAILED', details);
    this.name = 'AuthenticationError';
  }
}

/**
 * Authorization error
 */
export class AuthorizationError extends ApplicationError {
  constructor(message: string = 'Insufficient permissions', details?: Record<string, unknown>) {
    super(message, 403, 'AUTHORIZATION_FAILED', details);
    this.name = 'AuthorizationError';
  }
}

/**
 * Validation error
 */
export class ValidationError extends ApplicationError {
  constructor(message: string = 'Validation failed', details?: Record<string, unknown>) {
    super(message, 400, 'VALIDATION_FAILED', details);
    this.name = 'ValidationError';
  }
}

/**
 * Not found error
 */
export class NotFoundError extends ApplicationError {
  constructor(message: string = 'Resource not found', details?: Record<string, unknown>) {
    super(message, 404, 'NOT_FOUND', details);
    this.name = 'NotFoundError';
  }
}

/**
 * Rate limit error
 */
export class RateLimitError extends ApplicationError {
  constructor(message: string = 'Rate limit exceeded', details?: Record<string, unknown>) {
    super(message, 429, 'RATE_LIMIT_EXCEEDED', details);
    this.name = 'RateLimitError';
  }
}

/**
 * Conflict error
 */
export class ConflictError extends ApplicationError {
  constructor(message: string = 'Resource conflict', details?: Record<string, unknown>) {
    super(message, 409, 'CONFLICT', details);
    this.name = 'ConflictError';
  }
}

/**
 * Database error
 */
export class DatabaseError extends ApplicationError {
  constructor(message: string = 'Database operation failed', details?: Record<string, unknown>) {
    super(message, 500, 'DATABASE_ERROR', details);
    this.name = 'DatabaseError';
  }
}

/**
 * External service error
 */
export class ExternalServiceError extends ApplicationError {
  constructor(message: string = 'External service unavailable', details?: Record<string, unknown>) {
    super(message, 503, 'EXTERNAL_SERVICE_ERROR', details);
    this.name = 'ExternalServiceError';
  }
}

/**
 * Determine if error is operational (expected) or programmer error
 */
function isOperationalError(error: Error): boolean {
  if (error instanceof ApplicationError) {
    return true;
  }

  // Fastify validation errors
  if ((error as FastifyError).validation) {
    return true;
  }

  // Known operational error patterns
  const operationalPatterns = [
    /authentication/i,
    /authorization/i,
    /validation/i,
    /not found/i,
    /rate limit/i,
    /conflict/i,
  ];

  return operationalPatterns.some((pattern) => pattern.test(error.message));
}

/**
 * Extract error details for logging
 */
function extractErrorDetails(error: Error | FastifyError): Record<string, unknown> {
  const details: Record<string, unknown> = {
    name: error.name,
    message: error.message,
  };

  // Add Fastify-specific details
  if ('validation' in error && error.validation) {
    details.validation = error.validation;
  }

  if ('statusCode' in error && error.statusCode) {
    details.statusCode = error.statusCode;
  }

  if ('code' in error && error.code) {
    details.code = error.code;
  }

  // Add ApplicationError-specific details
  if (error instanceof ApplicationError && error.details) {
    details.applicationDetails = error.details;
  }

  return details;
}

/**
 * Format error for client response
 */
function formatErrorResponse(
  error: Error | FastifyError,
  correlationId: string,
  isDevelopment: boolean
): ErrorResponse {
  const response: ErrorResponse = {
    productName: 'Federis AI',
    error: error.message || 'An unexpected error occurred',
    code: 'INTERNAL_ERROR',
    correlationId,
    timestamp: new Date().toISOString(),
  };

  // Add specific error code if available
  if (error instanceof ApplicationError) {
    response.code = error.code;
    if (isDevelopment && error.details) {
      response.details = error.details;
    }
  } else if ('code' in error && typeof error.code === 'string') {
    response.code = error.code;
  }

  // Add validation details in development
  if (isDevelopment && 'validation' in error && error.validation) {
    response.details = {
      validation: error.validation,
    };
  }

  // Add stack trace in development
  if (isDevelopment && error.stack) {
    response.details = {
      ...response.details,
      stack: error.stack.split('\n'),
    };
  }

  return response;
}

/**
 * Determine HTTP status code from error
 */
function getStatusCode(error: Error | FastifyError): number {
  if (error instanceof ApplicationError) {
    return error.statusCode;
  }

  if ('statusCode' in error && typeof error.statusCode === 'number') {
    return error.statusCode;
  }

  if ('validation' in error && error.validation) {
    return 400;
  }

  // Check error message for common patterns
  const message = error.message.toLowerCase();

  if (message.includes('authentication') || message.includes('unauthorized')) {
    return 401;
  }

  if (message.includes('authorization') || message.includes('forbidden')) {
    return 403;
  }

  if (message.includes('not found')) {
    return 404;
  }

  if (message.includes('conflict')) {
    return 409;
  }

  if (message.includes('rate limit')) {
    return 429;
  }

  if (message.includes('validation')) {
    return 400;
  }

  return 500;
}

/**
 * Main error handler middleware for Fastify
 */
export async function errorHandler(
  error: Error | FastifyError,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);
  const statusCode = getStatusCode(error);
  const isDevelopment = process.env.NODE_ENV !== 'production';

  // Log based on error type and severity
  if (error instanceof AuthenticationError) {
    logAuthenticationFailure(request, error);
  } else if (error instanceof AuthorizationError) {
    logAuthorizationFailure(request, error.message);
  } else if (error instanceof ValidationError || ('validation' in error && error.validation)) {
    logValidationError(request, error);
  } else if (isOperationalError(error)) {
    // Log operational errors at warn level
    securityLogger.log({
      timestamp: new Date().toISOString(),
      correlationId,
      level: 'warn',
      type: 'VALIDATION_ERROR',
      errorMessage: error.message,
      errorStack: isDevelopment ? error.stack : undefined,
      statusCode,
      ...requestMetadata,
      metadata: extractErrorDetails(error),
    });
  } else {
    // Log programmer errors at critical level
    securityLogger.log({
      timestamp: new Date().toISOString(),
      correlationId,
      level: 'critical',
      type: 'SYSTEM_ERROR',
      errorMessage: error.message,
      errorStack: error.stack,
      statusCode,
      ...requestMetadata,
      metadata: extractErrorDetails(error),
    });

    // Also log to system error log for non-request errors
    logSystemError(error, {
      correlationId,
      ...requestMetadata,
    });
  }

  // Format and send error response
  const errorResponse = formatErrorResponse(error, correlationId, isDevelopment);

  await reply.status(statusCode).send(errorResponse);
}

/**
 * Not found handler for undefined routes
 */
export async function notFoundHandler(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);
  const securityLogger = getSecurityLogger();

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'warn',
    type: 'VALIDATION_ERROR',
    errorMessage: `Route not found: ${request.method} ${request.url}`,
    statusCode: 404,
    ...requestMetadata,
  });

  await reply.status(404).send({
    productName: 'Federis AI',
    error: `Route not found: ${request.method} ${request.url}`,
    code: 'NOT_FOUND',
    correlationId,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Graceful shutdown error handler
 */
export function createGracefulShutdownHandler(
  app: { close: () => Promise<void> }
): NodeJS.SignalsListener {
  return async (signal: NodeJS.Signals) => {
    console.log(`\nReceived ${signal}, starting graceful shutdown...`);

    const shutdownTimeout = setTimeout(() => {
      console.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, 30000); // 30 second timeout

    try {
      // Log shutdown event
      logSystemError(new Error(`Graceful shutdown initiated by ${signal}`), {
        signal,
        timestamp: new Date().toISOString(),
      });

      // Close Fastify server (stops accepting new connections)
      await app.close();

      // Shutdown security logger
      const securityLogger = getSecurityLogger();
      await securityLogger.shutdown();

      console.log('Graceful shutdown completed successfully');
      clearTimeout(shutdownTimeout);
      process.exit(0);
    } catch (error) {
      console.error('Error during graceful shutdown:', error);
      clearTimeout(shutdownTimeout);
      process.exit(1);
    }
  };
}

/**
 * Unhandled rejection handler
 */
export function unhandledRejectionHandler(
  reason: unknown,
  promise: Promise<unknown>
): void {
  console.error('Unhandled Promise Rejection:', reason);

  const error = reason instanceof Error
    ? reason
    : new Error(String(reason));

  logSystemError(error, {
    type: 'unhandled_rejection',
    promise: String(promise),
  });
}

/**
 * Uncaught exception handler
 */
export function uncaughtExceptionHandler(error: Error): void {
  console.error('Uncaught Exception:', error);

  logSystemError(error, {
    type: 'uncaught_exception',
  });

  // In production, exit gracefully
  if (process.env.NODE_ENV === 'production') {
    console.error('Uncaught exception in production, exiting...');
    process.exit(1);
  }
}

/**
 * Setup global error handlers
 */
export function setupGlobalErrorHandlers(
  app: { close: () => Promise<void> }
): void {
  // Graceful shutdown handlers
  process.on('SIGTERM', createGracefulShutdownHandler(app));
  process.on('SIGINT', createGracefulShutdownHandler(app));

  // Unhandled promise rejections
  process.on('unhandledRejection', unhandledRejectionHandler);

  // Uncaught exceptions
  process.on('uncaughtException', uncaughtExceptionHandler);
}

/**
 * Wrap async route handlers to catch errors
 */
export function asyncHandler<T>(
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<T>
) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<T> => {
    try {
      return await handler(request, reply);
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error(String(error));
    }
  };
}

/**
 * Create error from Zod validation failure
 */
export function createValidationError(
  zodError: { errors: Array<{ path: Array<string | number>; message: string }> }
): ValidationError {
  const errors = zodError.errors.map((err) => ({
    field: err.path.join('.'),
    message: err.message,
  }));

  return new ValidationError(
    'Request validation failed',
    { errors }
  );
}

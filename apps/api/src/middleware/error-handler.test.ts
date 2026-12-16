import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';
import {
  errorHandler,
  notFoundHandler,
  ApplicationError,
  AuthenticationError,
  AuthorizationError,
  ValidationError,
  NotFoundError,
  RateLimitError,
  ConflictError,
  DatabaseError,
  ExternalServiceError,
  asyncHandler,
  createValidationError,
  unhandledRejectionHandler,
  uncaughtExceptionHandler,
} from './error-handler.js';

// Mock security logger
vi.mock('./security-logger.js', () => ({
  getSecurityLogger: vi.fn(() => ({
    log: vi.fn(),
    shutdown: vi.fn(),
  })),
  generateCorrelationId: vi.fn(() => 'test-correlation-123'),
  extractRequestMetadata: vi.fn(() => ({
    userId: 'user-123',
    tenantId: 'tenant-456',
    ipAddress: '192.168.1.1',
    userAgent: 'test-agent',
    endpoint: '/test',
    method: 'GET',
  })),
  logAuthenticationFailure: vi.fn(),
  logAuthorizationFailure: vi.fn(),
  logValidationError: vi.fn(),
  logSystemError: vi.fn(),
}));

describe('Error Handler', () => {
  let mockRequest: FastifyRequest;
  let mockReply: FastifyReply;

  beforeEach(() => {
    mockRequest = {
      method: 'GET',
      url: '/api/test',
      ip: '192.168.1.1',
      headers: {
        'user-agent': 'test-agent',
      },
    } as unknown as FastifyRequest;

    mockReply = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      header: vi.fn().mockReturnThis(),
    } as unknown as FastifyReply;

    vi.clearAllMocks();
  });

  describe('ApplicationError Classes', () => {
    it('should create ApplicationError with correct properties', () => {
      const error = new ApplicationError('Test error', 500, 'TEST_ERROR', { detail: 'test' });

      expect(error.message).toBe('Test error');
      expect(error.statusCode).toBe(500);
      expect(error.code).toBe('TEST_ERROR');
      expect(error.details).toEqual({ detail: 'test' });
      expect(error.name).toBe('ApplicationError');
    });

    it('should create AuthenticationError', () => {
      const error = new AuthenticationError('Invalid token');

      expect(error.message).toBe('Invalid token');
      expect(error.statusCode).toBe(401);
      expect(error.code).toBe('AUTHENTICATION_FAILED');
      expect(error.name).toBe('AuthenticationError');
    });

    it('should create AuthorizationError', () => {
      const error = new AuthorizationError('Access denied');

      expect(error.message).toBe('Access denied');
      expect(error.statusCode).toBe(403);
      expect(error.code).toBe('AUTHORIZATION_FAILED');
      expect(error.name).toBe('AuthorizationError');
    });

    it('should create ValidationError', () => {
      const error = new ValidationError('Invalid input', { field: 'email' });

      expect(error.message).toBe('Invalid input');
      expect(error.statusCode).toBe(400);
      expect(error.code).toBe('VALIDATION_FAILED');
      expect(error.details).toEqual({ field: 'email' });
      expect(error.name).toBe('ValidationError');
    });

    it('should create NotFoundError', () => {
      const error = new NotFoundError('Model not found');

      expect(error.message).toBe('Model not found');
      expect(error.statusCode).toBe(404);
      expect(error.code).toBe('NOT_FOUND');
      expect(error.name).toBe('NotFoundError');
    });

    it('should create RateLimitError', () => {
      const error = new RateLimitError('Too many requests');

      expect(error.message).toBe('Too many requests');
      expect(error.statusCode).toBe(429);
      expect(error.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(error.name).toBe('RateLimitError');
    });

    it('should create ConflictError', () => {
      const error = new ConflictError('Resource already exists');

      expect(error.message).toBe('Resource already exists');
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('CONFLICT');
      expect(error.name).toBe('ConflictError');
    });

    it('should create DatabaseError', () => {
      const error = new DatabaseError('Connection failed');

      expect(error.message).toBe('Connection failed');
      expect(error.statusCode).toBe(500);
      expect(error.code).toBe('DATABASE_ERROR');
      expect(error.name).toBe('DatabaseError');
    });

    it('should create ExternalServiceError', () => {
      const error = new ExternalServiceError('Service unavailable');

      expect(error.message).toBe('Service unavailable');
      expect(error.statusCode).toBe(503);
      expect(error.code).toBe('EXTERNAL_SERVICE_ERROR');
      expect(error.name).toBe('ExternalServiceError');
    });
  });

  describe('errorHandler', () => {
    it('should handle ApplicationError with correct status code', async () => {
      const error = new ApplicationError('Test error', 418, 'TEST_ERROR');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(418);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          productName: 'Federis AI',
          error: 'Test error',
          code: 'TEST_ERROR',
          correlationId: 'test-correlation-123',
        })
      );
    });

    it('should handle AuthenticationError', async () => {
      const error = new AuthenticationError('Invalid credentials');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(401);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid credentials',
          code: 'AUTHENTICATION_FAILED',
        })
      );
    });

    it('should handle AuthorizationError', async () => {
      const error = new AuthorizationError('Insufficient permissions');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(403);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Insufficient permissions',
          code: 'AUTHORIZATION_FAILED',
        })
      );
    });

    it('should handle ValidationError', async () => {
      const error = new ValidationError('Validation failed', {
        errors: [{ field: 'email', message: 'Invalid email' }],
      });

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(400);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Validation failed',
          code: 'VALIDATION_FAILED',
        })
      );
    });

    it('should handle NotFoundError', async () => {
      const error = new NotFoundError('Resource not found');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(404);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Resource not found',
          code: 'NOT_FOUND',
        })
      );
    });

    it('should handle RateLimitError', async () => {
      const error = new RateLimitError('Rate limit exceeded');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(429);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Rate limit exceeded',
          code: 'RATE_LIMIT_EXCEEDED',
        })
      );
    });

    it('should handle generic Error with status code inference', async () => {
      const error = new Error('Authentication required');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(401);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Authentication required',
        })
      );
    });

    it('should default to 500 for unknown errors', async () => {
      const error = new Error('Something went wrong');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(500);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Something went wrong',
        })
      );
    });

    it('should include details in development mode', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';

      const error = new ApplicationError('Test error', 500, 'TEST_ERROR', {
        field: 'test',
      });

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({
            field: 'test',
          }),
        })
      );

      process.env.NODE_ENV = originalEnv;
    });

    it('should include stack trace in development mode', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';

      const error = new Error('Test error with stack');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({
            stack: expect.any(Array),
          }),
        })
      );

      process.env.NODE_ENV = originalEnv;
    });

    it('should not include sensitive details in production', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      const error = new ApplicationError('Test error', 500, 'TEST_ERROR', {
        sensitive: 'data',
      });

      await errorHandler(error, mockRequest, mockReply);

      const sendCall = (mockReply.send as any).mock.calls[0][0];
      expect(sendCall.details).toBeUndefined();

      process.env.NODE_ENV = originalEnv;
    });

    it('should handle Fastify validation errors', async () => {
      const error = {
        name: 'FastifyError',
        message: 'Validation failed',
        validation: [
          { instancePath: '/email', message: 'must be valid email' },
        ],
      } as any;

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(400);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Validation failed',
        })
      );
    });

    it('should use correlation ID from request if available', async () => {
      (mockRequest as any).correlationId = 'existing-correlation-456';
      const error = new Error('Test error');

      await errorHandler(error, mockRequest, mockReply);

      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: 'existing-correlation-456',
        })
      );
    });
  });

  describe('notFoundHandler', () => {
    it('should return 404 with proper message', async () => {
      await notFoundHandler(mockRequest, mockReply);

      expect(mockReply.status).toHaveBeenCalledWith(404);
      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          productName: 'Federis AI',
          error: 'Route not found: GET /api/test',
          code: 'NOT_FOUND',
          correlationId: expect.any(String),
        })
      );
    });

    it('should include correlation ID in response', async () => {
      (mockRequest as any).correlationId = 'test-correlation-789';

      await notFoundHandler(mockRequest, mockReply);

      expect(mockReply.send).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: 'test-correlation-789',
        })
      );
    });
  });

  describe('asyncHandler', () => {
    it('should handle successful async operations', async () => {
      const handler = asyncHandler(async (req, reply) => {
        return { success: true };
      });

      const result = await handler(mockRequest, mockReply);

      expect(result).toEqual({ success: true });
    });

    it('should catch and rethrow errors from async handlers', async () => {
      const handler = asyncHandler(async (req, reply) => {
        throw new Error('Async error');
      });

      await expect(handler(mockRequest, mockReply)).rejects.toThrow('Async error');
    });

    it('should convert non-Error throws to Error', async () => {
      const handler = asyncHandler(async (req, reply) => {
        throw 'String error';
      });

      await expect(handler(mockRequest, mockReply)).rejects.toThrow('String error');
    });
  });

  describe('createValidationError', () => {
    it('should create ValidationError from Zod error', () => {
      const zodError = {
        errors: [
          { path: ['email'], message: 'Invalid email format' },
          { path: ['password'], message: 'Password too short' },
        ],
      };

      const error = createValidationError(zodError);

      expect(error).toBeInstanceOf(ValidationError);
      expect(error.message).toBe('Request validation failed');
      expect(error.details).toEqual({
        errors: [
          { field: 'email', message: 'Invalid email format' },
          { field: 'password', message: 'Password too short' },
        ],
      });
    });

    it('should handle nested paths', () => {
      const zodError = {
        errors: [
          { path: ['user', 'profile', 'email'], message: 'Invalid email' },
        ],
      };

      const error = createValidationError(zodError);

      expect(error.details).toEqual({
        errors: [
          { field: 'user.profile.email', message: 'Invalid email' },
        ],
      });
    });
  });

  describe('unhandledRejectionHandler', () => {
    it('should handle Error instances', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const error = new Error('Unhandled rejection');
      const promise = Promise.reject(error).catch(() => {}); // Catch to prevent actual unhandled rejection

      unhandledRejectionHandler(error, promise);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Unhandled Promise Rejection:',
        error
      );

      consoleErrorSpy.mockRestore();
      await promise; // Wait for promise to settle
    });

    it('should handle non-Error rejections', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const reason = 'String rejection';
      const promise = Promise.reject(reason).catch(() => {}); // Catch to prevent actual unhandled rejection

      unhandledRejectionHandler(reason, promise);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Unhandled Promise Rejection:',
        reason
      );

      consoleErrorSpy.mockRestore();
      await promise; // Wait for promise to settle
    });
  });

  describe('uncaughtExceptionHandler', () => {
    it('should log uncaught exceptions', () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const error = new Error('Uncaught exception');

      uncaughtExceptionHandler(error);

      expect(consoleErrorSpy).toHaveBeenCalledWith('Uncaught Exception:', error);

      consoleErrorSpy.mockRestore();
    });

    it('should exit in production mode', () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      const processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const error = new Error('Fatal error');

      expect(() => uncaughtExceptionHandler(error)).toThrow('process.exit called');
      expect(processExitSpy).toHaveBeenCalledWith(1);

      processExitSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      process.env.NODE_ENV = originalEnv;
    });
  });
});

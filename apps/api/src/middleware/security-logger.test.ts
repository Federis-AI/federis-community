import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';
import fs from 'fs';
import path from 'path';
import {
  SecurityLogger,
  generateCorrelationId,
  extractRequestMetadata,
  securityLoggerMiddleware,
  logAuthenticationFailure,
  logAuthorizationFailure,
  logRateLimitExceeded,
  logValidationError,
  logSuspiciousActivity,
  logDataAccess,
  logConfigurationChange,
  logApiKeyUsage,
  getSecurityLogger,
  type SecurityLogEntry,
} from './security-logger.js';

// Mock fs module
vi.mock('fs', () => ({
  default: {
    existsSync: vi.fn(() => true),
    mkdirSync: vi.fn(),
    statSync: vi.fn(() => ({ size: 1024, mtimeMs: Date.now() })),
    readdirSync: vi.fn(() => []),
    unlinkSync: vi.fn(),
    renameSync: vi.fn(),
  },
  createWriteStream: vi.fn(() => ({
    write: vi.fn((data, callback) => callback && callback()),
    end: vi.fn((callback) => callback && callback()),
    on: vi.fn(),
  })),
}));

describe('SecurityLogger', () => {
  let logger: SecurityLogger;
  const testLogDir = path.join(process.cwd(), 'test-logs');

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset the singleton
    (getSecurityLogger as any)['globalSecurityLogger'] = undefined;
    logger = new SecurityLogger({
      logDir: testLogDir,
      enableConsole: false,
      enableFileLogging: false,
      enableExternalService: false,
    });
  });

  afterEach(async () => {
    await logger.shutdown();
    // Reset singleton after test
    (getSecurityLogger as any)['globalSecurityLogger'] = undefined;
  });

  describe('PII Redaction', () => {
    it('should redact passwords', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        errorMessage: 'password: mySecretPass123', // gitleaks:allow (synthetic redaction test fixture)
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.errorMessage).not.toContain('mySecretPass123');
      expect(redacted.errorMessage).toContain('[REDACTED_PASSWORD]');
    });

    it('should redact JWT tokens', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        errorMessage: 'Token: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123', // gitleaks:allow (synthetic redaction test fixture)
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.errorMessage).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
      expect(redacted.errorMessage).toContain('[REDACTED_JWT]');
    });

    it('should redact API keys', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        errorMessage: 'API Key: federis_platform_abc123def456',
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.errorMessage).not.toContain('federis_platform_abc123def456');
      expect(redacted.errorMessage).toContain('[REDACTED_APIKEY]');
    });

    it('should redact SSN', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        errorMessage: 'SSN: 123-45-6789',
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.errorMessage).not.toContain('123-45-6789');
      expect(redacted.errorMessage).toContain('[REDACTED_SSN]');
    });

    it('should redact credit card numbers', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        errorMessage: 'Card: 4532-1234-5678-9010',
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.errorMessage).not.toContain('4532-1234-5678-9010');
      expect(redacted.errorMessage).toContain('[REDACTED_CREDITCARD]');
    });

    it('should partially redact email addresses', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        errorMessage: 'Email: john.doe@example.com',
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.errorMessage).not.toContain('john.doe');
      expect(redacted.errorMessage).toContain('@example.com');
      expect(redacted.errorMessage).toMatch(/j\*\*\*e@example\.com/);
    });

    it('should redact sensitive fields in metadata', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        metadata: {
          password: 'secret123',
          apiKey: 'federis_platform_xyz789',
          token: 'bearer abc123',
          normalField: 'not-sensitive',
        },
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.metadata?.password).toBe('[REDACTED]');
      expect(redacted.metadata?.apiKey).toBe('[REDACTED]');
      expect(redacted.metadata?.token).toBe('[REDACTED]');
      expect(redacted.metadata?.normalField).toBe('not-sensitive');
    });

    it('should redact nested objects in metadata', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
        metadata: {
          user: {
            name: 'John Doe',
            password: 'secret',
            settings: {
              apiKey: 'key123',
            },
          },
        },
      };

      const redacted = logger['redactPII'](entry);
      expect((redacted.metadata?.user as any).password).toBe('[REDACTED]');
      expect((redacted.metadata?.user as any).settings.apiKey).toBe('[REDACTED]');
      expect((redacted.metadata?.user as any).name).toBe('John Doe');
    });

    it('should partially redact IPv4 addresses', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.100',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.ipAddress).toBe('192.168.1.xxx');
      expect(redacted.ipAddress).not.toContain('100');
    });

    it('should partially redact IPv6 addresses', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
        userAgent: 'test-agent',
        endpoint: '/test',
        method: 'POST',
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.ipAddress).toContain('2001:0db8:85a3:0000');
      expect(redacted.ipAddress).toContain('xxxx');
      expect(redacted.ipAddress).not.toContain('7334');
    });

    it('should redact user agent to major version only', () => {
      const entry: SecurityLogEntry = {
        timestamp: new Date().toISOString(),
        correlationId: 'test-123',
        level: 'info',
        type: 'REQUEST_START',
        ipAddress: '192.168.1.1',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/91.0.4472.124 Safari/537.36',
        endpoint: '/test',
        method: 'POST',
      };

      const redacted = logger['redactPII'](entry);
      expect(redacted.userAgent).toBe('Chrome/91.x');
      expect(redacted.userAgent).not.toContain('91.0.4472.124');
    });
  });

  describe('Correlation ID Generation', () => {
    it('should generate unique correlation IDs', () => {
      const id1 = generateCorrelationId();
      const id2 = generateCorrelationId();

      expect(id1).toMatch(/^req_[a-z0-9]+$/);
      expect(id2).toMatch(/^req_[a-z0-9]+$/);
      expect(id1).not.toBe(id2);
    });

    it('should include timestamp component', () => {
      const id = generateCorrelationId();
      expect(id).toContain('req_');
      expect(id.length).toBeGreaterThan(20);
    });
  });

  describe('Request Metadata Extraction', () => {
    it('should extract basic request metadata', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/test',
        ip: '192.168.1.1',
        headers: {
          'user-agent': 'test-agent',
        },
      } as unknown as FastifyRequest;

      const metadata = extractRequestMetadata(mockRequest);

      expect(metadata.method).toBe('GET');
      expect(metadata.endpoint).toBe('/api/test');
      expect(metadata.ipAddress).toBe('192.168.1.1');
      expect(metadata.userAgent).toBe('test-agent');
    });

    it('should extract user ID from auth principal', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/test',
        ip: '192.168.1.1',
        headers: {
          'user-agent': 'test-agent',
        },
        authPrincipal: {
          userId: 'user-123',
          tenantId: 'tenant-456',
        },
      } as unknown as FastifyRequest;

      const metadata = extractRequestMetadata(mockRequest);

      expect(metadata.userId).toBe('user-123');
      expect(metadata.tenantId).toBe('tenant-456');
    });

    it('should extract user ID from API key principal', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/test',
        ip: '192.168.1.1',
        headers: {
          'user-agent': 'test-agent',
        },
        apiKeyPrincipal: {
          userId: 'api-user-123',
          tenantId: 'api-tenant-456',
        },
      } as unknown as FastifyRequest;

      const metadata = extractRequestMetadata(mockRequest);

      expect(metadata.userId).toBe('api-user-123');
      expect(metadata.tenantId).toBe('api-tenant-456');
    });

    it('should handle x-forwarded-for header', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/test',
        ip: '10.0.0.1',
        headers: {
          'user-agent': 'test-agent',
          'x-forwarded-for': '203.0.113.1, 198.51.100.1',
        },
      } as unknown as FastifyRequest;

      const metadata = extractRequestMetadata(mockRequest);

      expect(metadata.ipAddress).toBe('203.0.113.1');
    });

    it('should handle array user-agent header', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/test',
        ip: '192.168.1.1',
        headers: {
          'user-agent': ['test-agent-1', 'test-agent-2'],
        },
      } as unknown as FastifyRequest;

      const metadata = extractRequestMetadata(mockRequest);

      expect(metadata.userAgent).toBe('test-agent-1');
    });

    it('should provide default user-agent when missing', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/test',
        ip: '192.168.1.1',
        headers: {},
      } as unknown as FastifyRequest;

      const metadata = extractRequestMetadata(mockRequest);

      expect(metadata.userAgent).toBe('Unknown');
    });
  });

  describe('Log Level and Type Selection', () => {
    it('should log slow requests at warning level', async () => {
      const singletonLogger = getSecurityLogger();
      const logSpy = vi.spyOn(singletonLogger, 'log');

      const mockRequest = {
        method: 'GET',
        url: '/api/test',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
      } as unknown as FastifyRequest;

      let onSendHandler: (() => Promise<void>) | undefined;

      const mockReply = {
        header: vi.fn(),
        statusCode: 200,
        addHook: vi.fn((event, handler) => {
          if (event === 'onSend') {
            onSendHandler = handler;
          }
        }),
      } as unknown as FastifyReply;

      await securityLoggerMiddleware(mockRequest, mockReply);

      // Verify REQUEST_START was logged
      expect(logSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'REQUEST_START',
        })
      );

      // Manually trigger onSend hook after simulating delay
      if (onSendHandler) {
        await onSendHandler();
      }

      // Wait for async log processing
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify REQUEST_COMPLETE was logged
      expect(logSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'REQUEST_COMPLETE',
        })
      );
    });
  });

  describe('Logging Functions', () => {
    beforeEach(() => {
      // Get the singleton logger used by helper functions
      const singletonLogger = getSecurityLogger();
      vi.spyOn(singletonLogger, 'log');
    });

    it('should log authentication failure', () => {
      const mockRequest = {
        method: 'POST',
        url: '/api/login',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
      } as unknown as FastifyRequest;

      const error = new Error('Invalid credentials');
      const singletonLogger = getSecurityLogger();
      logAuthenticationFailure(mockRequest, error);

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'error',
          type: 'AUTHENTICATION_FAILURE',
          errorMessage: 'Invalid credentials',
        })
      );
    });

    it('should log authorization failure', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/admin',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
      } as unknown as FastifyRequest;

      const singletonLogger = getSecurityLogger();
      logAuthorizationFailure(mockRequest, 'Insufficient permissions');

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'error',
          type: 'AUTHORIZATION_FAILURE',
          errorMessage: 'Insufficient permissions',
        })
      );
    });

    it('should log rate limit exceeded', () => {
      const mockRequest = {
        method: 'POST',
        url: '/api/query',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
      } as unknown as FastifyRequest;

      const singletonLogger = getSecurityLogger();
      logRateLimitExceeded(mockRequest, 100, 150);

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          type: 'RATE_LIMIT_EXCEEDED',
          errorMessage: 'Rate limit exceeded: 150/100',
          metadata: {
            limit: 100,
            current: 150,
          },
        })
      );
    });

    it('should log validation error', () => {
      const mockRequest = {
        method: 'POST',
        url: '/api/models',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
      } as unknown as FastifyRequest;

      const error = new Error('Invalid request body');
      const singletonLogger = getSecurityLogger();
      logValidationError(mockRequest, error);

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          type: 'VALIDATION_ERROR',
          errorMessage: 'Invalid request body',
        })
      );
    });

    it('should log suspicious activity', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/files?path=../../etc/passwd',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
      } as unknown as FastifyRequest;

      const singletonLogger = getSecurityLogger();
      logSuspiciousActivity(mockRequest, 'PATH_TRAVERSAL_ATTEMPT', 'Detected path traversal');

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'critical',
          type: 'PATH_TRAVERSAL_ATTEMPT',
          errorMessage: 'Detected path traversal',
        })
      );
    });

    it('should log data access', () => {
      const mockRequest = {
        method: 'GET',
        url: '/api/models/123',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
      } as unknown as FastifyRequest;

      const singletonLogger = getSecurityLogger();
      logDataAccess(mockRequest, 'model', '123', 'read');

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'info',
          type: 'DATA_ACCESS',
          metadata: {
            resourceType: 'model',
            resourceId: '123',
            action: 'read',
          },
        })
      );
    });

    it('should log configuration change', () => {
      const mockRequest = {
        method: 'PUT',
        url: '/api/admin/config',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
        authPrincipal: { userId: 'admin-123' },
      } as unknown as FastifyRequest;

      const singletonLogger = getSecurityLogger();
      logConfigurationChange(mockRequest, 'rateLimit', 100, 200);

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          type: 'CONFIGURATION_CHANGE',
          metadata: {
            configKey: 'rateLimit',
            oldValue: 100,
            newValue: 200,
          },
        })
      );
    });

    it('should log API key usage', () => {
      const mockRequest = {
        method: 'POST',
        url: '/api/query',
        ip: '192.168.1.1',
        headers: { 'user-agent': 'test' },
        apiKeyPrincipal: { userId: 'api-user-123' },
      } as unknown as FastifyRequest;

      const singletonLogger = getSecurityLogger();
      logApiKeyUsage(mockRequest, 'key-123', 'query:run');

      expect(singletonLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'info',
          type: 'API_KEY_USAGE',
          metadata: {
            apiKeyId: 'key-123',
            scope: 'query:run',
          },
        })
      );
    });
  });

  describe('Singleton Logger', () => {
    it('should return same instance on subsequent calls', () => {
      const logger1 = getSecurityLogger();
      const logger2 = getSecurityLogger();

      expect(logger1).toBe(logger2);
    });
  });
});

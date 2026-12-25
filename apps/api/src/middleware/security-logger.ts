import type { FastifyRequest, FastifyReply } from 'fastify';
import fs from 'fs';
import path from 'path';
import { createWriteStream } from 'fs';
import type { WriteStream } from 'fs';

/**
 * Security log levels
 */
export type SecurityLogLevel = 'info' | 'warn' | 'error' | 'critical';

/**
 * Security event types
 */
export type SecurityEventType =
  | 'REQUEST_START'
  | 'REQUEST_COMPLETE'
  | 'AUTHENTICATION_FAILURE'
  | 'AUTHORIZATION_FAILURE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'VALIDATION_ERROR'
  | 'SUSPICIOUS_ACTIVITY'
  | 'DATA_ACCESS'
  | 'CONFIGURATION_CHANGE'
  | 'API_KEY_USAGE'
  | 'SQL_INJECTION_ATTEMPT'
  | 'XSS_ATTEMPT'
  | 'PATH_TRAVERSAL_ATTEMPT'
  | 'SYSTEM_ERROR'
  | 'SLOW_REQUEST';

/**
 * Structure of a security log entry
 */
export interface SecurityLogEntry {
  timestamp: string;
  correlationId: string;
  level: SecurityLogLevel;
  type: SecurityEventType;
  userId?: string;
  tenantId?: string;
  ipAddress: string;
  userAgent: string;
  endpoint: string;
  method: string;
  statusCode?: number;
  errorMessage?: string;
  errorStack?: string;
  duration?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Configuration for the security logger
 */
export interface SecurityLoggerConfig {
  logDir: string;
  maxFileSize: number; // in bytes
  retentionDays: number;
  enableConsole: boolean;
  enableFileLogging: boolean;
  enableExternalService: boolean;
  externalServiceUrl?: string;
  externalServiceApiKey?: string;
  slowRequestThresholdMs: number;
  criticalSlowRequestThresholdMs: number;
}

/**
 * PII patterns to redact from logs
 * Order matters - more specific patterns should come first
 */
const PII_PATTERNS = {
  // JWT tokens (must come before generic token pattern)
  jwt: /eyJ[a-zA-Z0-9_-]*\.eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*/g,
  // API key patterns (must come before generic token pattern)
  apiKey: /(?:federis_|api_key_)[a-zA-Z0-9_-]{20,}/gi,
  // Password patterns
  password: /password["\s:=]+[^\s,"'}]+/gi,
  // SSN patterns
  ssn: /\b\d{3}-\d{2}-\d{4}\b/g,
  // Credit card patterns
  creditCard: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g,
  // Email patterns (partial redaction)
  email: /([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g,
  // Generic token patterns (must come last)
  token: /(?:bearer\s+)?[a-zA-Z0-9_-]{20,}/gi,
};

/**
 * Fields that should be completely redacted if they contain sensitive data
 */
const SENSITIVE_FIELD_NAMES = new Set([
  'password',
  'token',
  'apiKey',
  'api_key',
  'secret',
  'authorization',
  'x-federis-api-key',
  'x-api-key',
  'creditCard',
  'credit_card',
  'ssn',
  'social_security',
  'privateKey',
  'private_key',
]);

/**
 * Main security logger class
 */
export class SecurityLogger {
  private config: SecurityLoggerConfig;
  private currentLogStream?: WriteStream;
  private currentLogFile?: string;
  private rotationCheckInterval?: NodeJS.Timeout;
  private logQueue: SecurityLogEntry[] = [];
  private isProcessingQueue = false;

  constructor(config: Partial<SecurityLoggerConfig> = {}) {
    this.config = {
      logDir: config.logDir || path.join(process.cwd(), 'logs', 'security'),
      maxFileSize: config.maxFileSize || 100 * 1024 * 1024, // 100MB
      retentionDays: config.retentionDays || 30,
      enableConsole: config.enableConsole ?? true,
      enableFileLogging: config.enableFileLogging ?? true,
      enableExternalService: config.enableExternalService ?? false,
      externalServiceUrl: config.externalServiceUrl,
      externalServiceApiKey: config.externalServiceApiKey,
      slowRequestThresholdMs: config.slowRequestThresholdMs || 1000,
      criticalSlowRequestThresholdMs: config.criticalSlowRequestThresholdMs || 5000,
    };

    if (this.config.enableFileLogging) {
      this.ensureLogDirectory();
      this.initializeLogStream();
      this.startRotationCheck();
      this.cleanOldLogs();
    }
  }

  /**
   * Log a security event
   */
  log(entry: SecurityLogEntry): void {
    const redactedEntry = this.redactPII(entry);

    // Add to queue for async processing
    this.logQueue.push(redactedEntry);

    // Process queue if not already processing
    if (!this.isProcessingQueue) {
      void this.processLogQueue();
    }
  }

  /**
   * Process the log queue asynchronously
   */
  private async processLogQueue(): Promise<void> {
    if (this.isProcessingQueue || this.logQueue.length === 0) {
      return;
    }

    this.isProcessingQueue = true;

    try {
      while (this.logQueue.length > 0) {
        const entry = this.logQueue.shift();
        if (!entry) continue;

        // Write to all enabled destinations
        if (this.config.enableConsole) {
          this.writeToConsole(entry);
        }

        if (this.config.enableFileLogging) {
          this.writeToFile(entry);
        }

        if (this.config.enableExternalService) {
          await this.sendToExternalService(entry);
        }
      }
    } finally {
      this.isProcessingQueue = false;
    }
  }

  /**
   * Redact PII from log entry
   */
  private redactPII(entry: SecurityLogEntry): SecurityLogEntry {
    const redacted = { ...entry };

    // Redact error messages
    if (redacted.errorMessage) {
      redacted.errorMessage = this.redactString(redacted.errorMessage);
    }

    // Redact error stack (but keep structure)
    if (redacted.errorStack) {
      redacted.errorStack = this.redactString(redacted.errorStack);
    }

    // Redact metadata
    if (redacted.metadata) {
      redacted.metadata = this.redactObject(redacted.metadata);
    }

    // Partially redact user agent (keep browser/version, remove detailed info)
    if (redacted.userAgent) {
      redacted.userAgent = this.redactUserAgent(redacted.userAgent);
    }

    // Partially redact IP (keep first 3 octets for IPv4)
    if (redacted.ipAddress) {
      redacted.ipAddress = this.redactIP(redacted.ipAddress);
    }

    return redacted;
  }

  /**
   * Redact PII patterns from a string
   */
  private redactString(value: string): string {
    let redacted = value;

    // Apply all PII patterns
    for (const [key, pattern] of Object.entries(PII_PATTERNS)) {
      if (key === 'email') {
        // Partial email redaction: keep domain, redact local part
        redacted = redacted.replace(pattern, (match, local, domain) => {
          const redactedLocal = local.length > 2
            ? `${local[0]}***${local[local.length - 1]}`
            : '***';
          return `${redactedLocal}@${domain}`;
        });
      } else {
        // Full redaction for other patterns
        redacted = redacted.replace(pattern, `[REDACTED_${key.toUpperCase()}]`);
      }
    }

    return redacted;
  }

  /**
   * Redact sensitive fields from an object
   */
  private redactObject(obj: Record<string, unknown>): Record<string, unknown> {
    const redacted: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();

      // Check if field name is sensitive (including underscored versions)
      const normalizedKey = lowerKey.replace(/_/g, '');
      const isSensitive = SENSITIVE_FIELD_NAMES.has(lowerKey) ||
                         SENSITIVE_FIELD_NAMES.has(normalizedKey) ||
                         Array.from(SENSITIVE_FIELD_NAMES).some(name =>
                           lowerKey.includes(name.toLowerCase().replace(/_/g, ''))
                         );

      if (isSensitive) {
        redacted[key] = '[REDACTED]';
        continue;
      }

      // Recursively redact nested objects
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        redacted[key] = this.redactObject(value as Record<string, unknown>);
      } else if (Array.isArray(value)) {
        redacted[key] = value.map((item) =>
          item && typeof item === 'object'
            ? this.redactObject(item as Record<string, unknown>)
            : this.redactString(String(item))
        );
      } else if (typeof value === 'string') {
        redacted[key] = this.redactString(value);
      } else {
        redacted[key] = value;
      }
    }

    return redacted;
  }

  /**
   * Redact user agent (keep browser info, remove detailed version)
   */
  private redactUserAgent(userAgent: string): string {
    // Extract browser name and major version only
    const browserMatch = userAgent.match(/(Chrome|Firefox|Safari|Edge|Opera)\/(\d+)/);
    if (browserMatch) {
      return `${browserMatch[1]}/${browserMatch[2]}.x`;
    }
    return 'Unknown Browser';
  }

  /**
   * Redact IP address (keep first 3 octets for IPv4, first 4 groups for IPv6)
   */
  private redactIP(ip: string): string {
    // IPv4
    if (ip.includes('.')) {
      const parts = ip.split('.');
      if (parts.length === 4) {
        return `${parts[0]}.${parts[1]}.${parts[2]}.xxx`;
      }
    }

    // IPv6
    if (ip.includes(':')) {
      const parts = ip.split(':');
      if (parts.length >= 4) {
        return `${parts.slice(0, 4).join(':')}:xxxx:xxxx:xxxx:xxxx`;
      }
    }

    return 'xxx.xxx.xxx.xxx';
  }

  /**
   * Write log entry to console
   */
  private writeToConsole(entry: SecurityLogEntry): void {
    const level = entry.level.toUpperCase();
    const color = this.getColorForLevel(entry.level);
    const timestamp = new Date(entry.timestamp).toISOString();

    const logLine = `${color}[${level}]${this.resetColor()} ${timestamp} [${entry.correlationId}] ${entry.type} - ${entry.method} ${entry.endpoint}`;

    if (entry.level === 'error' || entry.level === 'critical') {
      console.error(logLine);
      if (entry.errorMessage) {
        console.error(`  Error: ${entry.errorMessage}`);
      }
    } else if (entry.level === 'warn') {
      console.warn(logLine);
    } else {
      console.log(logLine);
    }
  }

  /**
   * Get ANSI color code for log level
   */
  private getColorForLevel(level: SecurityLogLevel): string {
    switch (level) {
      case 'critical': return '\x1b[41m\x1b[37m'; // Red background, white text
      case 'error': return '\x1b[31m'; // Red text
      case 'warn': return '\x1b[33m'; // Yellow text
      case 'info': return '\x1b[36m'; // Cyan text
      default: return '';
    }
  }

  /**
   * Reset ANSI color
   */
  private resetColor(): string {
    return '\x1b[0m';
  }

  /**
   * Write log entry to file
   */
  private writeToFile(entry: SecurityLogEntry): void {
    if (!this.currentLogStream) {
      return;
    }

    const logLine = JSON.stringify(entry) + '\n';

    try {
      this.currentLogStream.write(logLine, (error) => {
        if (error) {
          console.error('Failed to write to log file:', error);
        }
      });
    } catch (error) {
      console.error('Error writing to log stream:', error);
    }
  }

  /**
   * Send log entry to external service (e.g., Datadog, Splunk)
   */
  private async sendToExternalService(entry: SecurityLogEntry): Promise<void> {
    if (!this.config.externalServiceUrl) {
      return;
    }

    try {
      const response = await fetch(this.config.externalServiceUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.config.externalServiceApiKey
            ? { 'Authorization': `Bearer ${this.config.externalServiceApiKey}` }
            : {}),
        },
        body: JSON.stringify(entry),
        signal: AbortSignal.timeout(5_000),
      });

      if (!response.ok) {
        console.error(`Failed to send log to external service: ${response.status} ${response.statusText}`);
      }
    } catch (error) {
      console.error('Error sending log to external service:', error);
    }
  }

  /**
   * Ensure log directory exists
   */
  private ensureLogDirectory(): void {
    try {
      if (!fs.existsSync(this.config.logDir)) {
        fs.mkdirSync(this.config.logDir, { recursive: true });
      }
    } catch (error) {
      console.error('Failed to create log directory:', error);
    }
  }

  /**
   * Initialize log stream with daily rotation
   */
  private initializeLogStream(): void {
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
    const logFileName = `security-${today}.log`;
    const logFilePath = path.join(this.config.logDir, logFileName);

    // Close existing stream if any
    if (this.currentLogStream) {
      this.currentLogStream.end();
    }

    this.currentLogFile = logFilePath;
    this.currentLogStream = createWriteStream(logFilePath, { flags: 'a' });

    this.currentLogStream.on('error', (error) => {
      console.error('Log stream error:', error);
    });
  }

  /**
   * Check if log rotation is needed
   */
  private checkRotation(): void {
    if (!this.currentLogFile) {
      return;
    }

    try {
      // Check if we need to rotate based on date
      const today = new Date().toISOString().split('T')[0];
      const currentDate = path.basename(this.currentLogFile, '.log').split('-').slice(1).join('-');

      if (currentDate !== today) {
        this.initializeLogStream();
        return;
      }

      // Check if we need to rotate based on file size
      const stats = fs.statSync(this.currentLogFile);
      if (stats.size >= this.config.maxFileSize) {
        const timestamp = Date.now();
        const rotatedFile = this.currentLogFile.replace('.log', `.${timestamp}.log`);

        // Close current stream
        if (this.currentLogStream) {
          this.currentLogStream.end();
        }

        // Rename current file
        fs.renameSync(this.currentLogFile, rotatedFile);

        // Create new stream
        this.initializeLogStream();
      }
    } catch (error) {
      console.error('Error checking log rotation:', error);
    }
  }

  /**
   * Start periodic rotation check
   */
  private startRotationCheck(): void {
    // Check every 5 minutes
    this.rotationCheckInterval = setInterval(() => {
      this.checkRotation();
    }, 5 * 60 * 1000);
  }

  /**
   * Clean up old log files based on retention policy
   */
  private cleanOldLogs(): void {
    try {
      const files = fs.readdirSync(this.config.logDir);
      const now = Date.now();
      const retentionMs = this.config.retentionDays * 24 * 60 * 60 * 1000;

      for (const file of files) {
        if (!file.startsWith('security-') || !file.endsWith('.log')) {
          continue;
        }

        const filePath = path.join(this.config.logDir, file);
        const stats = fs.statSync(filePath);
        const fileAge = now - stats.mtimeMs;

        if (fileAge > retentionMs) {
          fs.unlinkSync(filePath);
          console.log(`Deleted old log file: ${file}`);
        }
      }
    } catch (error) {
      console.error('Error cleaning old logs:', error);
    }
  }

  /**
   * Gracefully shutdown the logger
   */
  async shutdown(): Promise<void> {
    // Stop rotation check
    if (this.rotationCheckInterval) {
      clearInterval(this.rotationCheckInterval);
    }

    // Process remaining logs
    await this.processLogQueue();

    // Close log stream
    if (this.currentLogStream) {
      return new Promise((resolve) => {
        this.currentLogStream!.end(() => {
          resolve();
        });
      });
    }
  }
}

/**
 * Generate a correlation ID for request tracking
 */
export function generateCorrelationId(): string {
  const timestamp = Date.now().toString(36);
  const randomPart = Math.random().toString(36).substring(2, 15);
  return `req_${timestamp}${randomPart}`;
}

/**
 * Extract request metadata for logging
 */
export function extractRequestMetadata(request: FastifyRequest): {
  userId?: string;
  tenantId?: string;
  ipAddress: string;
  userAgent: string;
  endpoint: string;
  method: string;
} {
  // Extract user information
  const userId = request.apiKeyPrincipal?.actorId ||
                 (request.apiKeyPrincipal as any)?.userId ||
                 request.authPrincipal?.subject ||
                 request.authPrincipal?.userId ||
                 (request.user as any)?.userId ||
                 (request.user as any)?.id;

  const tenantId = (request.apiKeyPrincipal as any)?.tenantId ||
                   (request.user as any)?.tenantId ||
                   (request.authPrincipal as any)?.tenantId;

  // Extract IP address (handle proxies)
  const forwardedFor = request.headers['x-forwarded-for'];
  const forwardedIp = Array.isArray(forwardedFor)
    ? forwardedFor[0]
    : forwardedFor?.split(',')[0]?.trim();
  const ipAddress = forwardedIp || request.ip || 'Unknown';

  // Extract user agent
  const userAgent = Array.isArray(request.headers['user-agent'])
    ? request.headers['user-agent'][0]
    : request.headers['user-agent'] || 'Unknown';

  return {
    userId,
    tenantId,
    ipAddress,
    userAgent,
    endpoint: request.url,
    method: request.method,
  };
}

/**
 * Create a singleton security logger instance
 */
let globalSecurityLogger: SecurityLogger | undefined;

export function getSecurityLogger(config?: Partial<SecurityLoggerConfig>): SecurityLogger {
  if (!globalSecurityLogger) {
    globalSecurityLogger = new SecurityLogger(config);
  }
  return globalSecurityLogger;
}

/**
 * Fastify middleware for security logging
 */
export async function securityLoggerMiddleware(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const securityLogger = getSecurityLogger();
  const correlationId = generateCorrelationId();

  // Attach correlation ID to request for use in other middlewares
  (request as any).correlationId = correlationId;

  // Add correlation ID to response header
  reply.header('X-Correlation-ID', correlationId);

  const startTime = Date.now();
  const requestMetadata = extractRequestMetadata(request);

  // Log request start
  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'info',
    type: 'REQUEST_START',
    ...requestMetadata,
    metadata: {
      query: request.query,
      // Don't log body as it may contain sensitive data
      contentType: request.headers['content-type'],
    },
  });

  const logResponseCompletion = () => {
    const duration = Date.now() - startTime;

    // Determine log level based on duration
    let level: SecurityLogLevel = 'info';
    let type: SecurityEventType = 'REQUEST_COMPLETE';

    if (duration > securityLogger['config'].criticalSlowRequestThresholdMs) {
      level = 'critical';
      type = 'SLOW_REQUEST';
    } else if (duration > securityLogger['config'].slowRequestThresholdMs) {
      level = 'warn';
      type = 'SLOW_REQUEST';
    }

    // Also adjust level based on status code
    if (reply.statusCode >= 500) {
      level = 'error';
    } else if (reply.statusCode >= 400) {
      level = 'warn';
    }

    securityLogger.log({
      timestamp: new Date().toISOString(),
      correlationId,
      level,
      type,
      statusCode: reply.statusCode,
      duration,
      ...requestMetadata,
      metadata: {
        statusCodeGroup: `${Math.floor(reply.statusCode / 100)}xx`,
      },
    });
  };

  // Hook into response completion
  if (reply.raw?.once) {
    reply.raw.once('finish', logResponseCompletion);
  } else {
    (reply as any).addHook?.('onSend', async () => {
      logResponseCompletion();
    });
  }
}

/**
 * Log authentication failure
 */
export function logAuthenticationFailure(
  request: FastifyRequest,
  error: Error
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'error',
    type: 'AUTHENTICATION_FAILURE',
    errorMessage: error.message,
    errorStack: error.stack,
    ...requestMetadata,
  });
}

/**
 * Log authorization failure
 */
export function logAuthorizationFailure(
  request: FastifyRequest,
  reason: string
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'error',
    type: 'AUTHORIZATION_FAILURE',
    errorMessage: reason,
    ...requestMetadata,
  });
}

/**
 * Log rate limit exceeded
 */
export function logRateLimitExceeded(
  request: FastifyRequest,
  limit: number,
  current: number
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'warn',
    type: 'RATE_LIMIT_EXCEEDED',
    errorMessage: `Rate limit exceeded: ${current}/${limit}`,
    ...requestMetadata,
    metadata: {
      limit,
      current,
    },
  });
}

/**
 * Log validation error
 */
export function logValidationError(
  request: FastifyRequest,
  error: Error
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'warn',
    type: 'VALIDATION_ERROR',
    errorMessage: error.message,
    ...requestMetadata,
  });
}

/**
 * Log suspicious activity
 */
export function logSuspiciousActivity(
  request: FastifyRequest,
  activityType: 'SQL_INJECTION_ATTEMPT' | 'XSS_ATTEMPT' | 'PATH_TRAVERSAL_ATTEMPT',
  details: string
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'critical',
    type: activityType,
    errorMessage: details,
    ...requestMetadata,
  });
}

/**
 * Log data access
 */
export function logDataAccess(
  request: FastifyRequest,
  resourceType: string,
  resourceId: string,
  action: string
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'info',
    type: 'DATA_ACCESS',
    ...requestMetadata,
    metadata: {
      resourceType,
      resourceId,
      action,
    },
  });
}

/**
 * Log configuration change
 */
export function logConfigurationChange(
  request: FastifyRequest,
  configKey: string,
  oldValue: unknown,
  newValue: unknown
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'warn',
    type: 'CONFIGURATION_CHANGE',
    ...requestMetadata,
    metadata: {
      configKey,
      oldValue,
      newValue,
    },
  });
}

/**
 * Log API key usage
 */
export function logApiKeyUsage(
  request: FastifyRequest,
  apiKeyId: string,
  scope: string
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = (request as any).correlationId || generateCorrelationId();
  const requestMetadata = extractRequestMetadata(request);

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'info',
    type: 'API_KEY_USAGE',
    ...requestMetadata,
    metadata: {
      apiKeyId,
      scope,
    },
  });
}

/**
 * Log system error
 */
export function logSystemError(
  error: Error,
  context?: Record<string, unknown>
): void {
  const securityLogger = getSecurityLogger();
  const correlationId = generateCorrelationId();

  securityLogger.log({
    timestamp: new Date().toISOString(),
    correlationId,
    level: 'critical',
    type: 'SYSTEM_ERROR',
    errorMessage: error.message,
    errorStack: error.stack,
    ipAddress: 'system',
    userAgent: 'system',
    endpoint: 'system',
    method: 'SYSTEM',
    metadata: context,
  });
}

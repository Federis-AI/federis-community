/**
 * Request Validation Middleware
 *
 * Features:
 * - Schema validation (Zod)
 * - Input sanitization
 * - SQL injection prevention
 * - XSS prevention
 * - Path traversal prevention
 * - Request size limits
 * - Content-type validation
 * - Rate limiting integration
 * - Audit logging
 */

import { z } from 'zod/v3';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import crypto from 'crypto';

// ============================================================================
// Types
// ============================================================================

export interface ValidationConfig {
  bodySchema?: z.ZodSchema;
  querySchema?: z.ZodSchema;
  paramsSchema?: z.ZodSchema;
  headersSchema?: z.ZodSchema;
  requireAuth?: boolean;
  requireAPIKey?: boolean;
  requiredScopes?: string[];
  maxBodySize?: number; // bytes
  allowedContentTypes?: string[];
  sanitizeInput?: boolean;
  logValidation?: boolean;
}

export interface ValidationError {
  field: string;
  message: string;
  value?: any;
}

export interface ValidationResult {
  valid: boolean;
  errors?: ValidationError[];
  sanitized?: {
    body?: any;
    query?: any;
    params?: any;
  };
}

// ============================================================================
// Input Sanitization
// ============================================================================

export class InputSanitizer {
  /**
   * Remove SQL injection patterns
   */
  static sanitizeSQL(input: string): string {
    // Remove common SQL injection patterns
    const sqlPatterns = [
      /(\bUNION\b.*\bSELECT\b)/gi,
      /(\bDROP\b.*\bTABLE\b)/gi,
      /(\bDELETE\b.*\bFROM\b)/gi,
      /(\bINSERT\b.*\bINTO\b)/gi,
      /(\bUPDATE\b.*\bSET\b)/gi,
      /(--[^\n]*)/g, // SQL comments
      /([;'])/g // Dangerous characters
    ];

    let sanitized = input;
    for (const pattern of sqlPatterns) {
      sanitized = sanitized.replace(pattern, '');
    }

    return sanitized.trim();
  }

  /**
   * Remove XSS attack vectors
   */
  static sanitizeXSS(input: string): string {
    // Remove script tags and event handlers
    const xssPatterns = [
      /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi,
      /<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi,
      /on\w+\s*=\s*["'][^"']*["']/gi, // event handlers
      /javascript:/gi,
      /<embed\b[^>]*>/gi,
      /<object\b[^>]*>/gi
    ];

    let sanitized = input;
    let previous: string;
    do {
      previous = sanitized;
      for (const pattern of xssPatterns) {
        sanitized = sanitized.replace(pattern, '');
      }
    } while (sanitized !== previous);

    // Encode HTML entities
    sanitized = sanitized
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#x27;')
      .replace(/\//g, '&#x2F;');

    return sanitized;
  }

  /**
   * Prevent path traversal attacks
   */
  static sanitizePath(input: string): string {
    // Remove path traversal patterns
    const pathPatterns = [
      /\.\./g, // Parent directory
      /~\//g, // Home directory
      /\/\//g, // Double slashes
      /\\/g // Backslashes
    ];

    let sanitized = input;
    for (const pattern of pathPatterns) {
      sanitized = sanitized.replace(pattern, '');
    }

    return sanitized.trim();
  }

  /**
   * Sanitize command injection
   */
  static sanitizeCommand(input: string): string {
    // Remove shell metacharacters
    const commandPatterns = [
      /[;&|`$()]/g,
      /\$\(/g,
      /`[^`]*`/g,
      /(&&|\|\|)/g
    ];

    let sanitized = input;
    for (const pattern of commandPatterns) {
      sanitized = sanitized.replace(pattern, '');
    }

    return sanitized.trim();
  }

  /**
   * Sanitize object recursively
   */
  static sanitizeObject(obj: any): any {
    if (typeof obj === 'string') {
      // Apply all sanitization methods
      let sanitized = obj;
      sanitized = this.sanitizeSQL(sanitized);
      sanitized = this.sanitizeXSS(sanitized);
      sanitized = this.sanitizePath(sanitized);
      sanitized = this.sanitizeCommand(sanitized);
      return sanitized;
    }

    if (Array.isArray(obj)) {
      return obj.map(item => this.sanitizeObject(item));
    }

    if (typeof obj === 'object' && obj !== null) {
      const sanitized: any = {};
      for (const [key, value] of Object.entries(obj)) {
        sanitized[key] = this.sanitizeObject(value);
      }
      return sanitized;
    }

    return obj;
  }
}

// ============================================================================
// Attack Detection
// ============================================================================

export class AttackDetector {
  /**
   * Detect SQL injection attempts
   */
  static detectSQLInjection(input: string): boolean {
    const sqlPatterns = [
      /(\bUNION\b.*\bSELECT\b)/i,
      /(\bDROP\b.*\bTABLE\b)/i,
      /(\bDELETE\b.*\bFROM\b)/i,
      /(\bINSERT\b.*\bINTO\b)/i,
      /'.*OR.*'.*=.*'/i,
      /--[^\n]*/,
      /\/\*.*\*\//
    ];

    return sqlPatterns.some(pattern => pattern.test(input));
  }

  /**
   * Detect XSS attempts
   */
  static detectXSS(input: string): boolean {
    const xssPatterns = [
      /<script\b/i,
      /<iframe\b/i,
      /on\w+\s*=/i,
      /javascript:/i,
      /<embed\b/i,
      /<object\b/i
    ];

    return xssPatterns.some(pattern => pattern.test(input));
  }

  /**
   * Detect path traversal attempts
   */
  static detectPathTraversal(input: string): boolean {
    const pathPatterns = [
      /\.\.\//,
      /\.\.\\/,
      /~\//,
      /\/etc\/passwd/i,
      /\/windows\/system32/i
    ];

    return pathPatterns.some(pattern => pattern.test(input));
  }

  /**
   * Detect command injection attempts
   */
  static detectCommandInjection(input: string): boolean {
    const commandPatterns = [
      /[;&|`$()]/,
      /\$\(/,
      /`[^`]*`/,
      /(&&|\|\|)/,
      /\b(cat|ls|rm|wget|curl|chmod|chown)\b/i
    ];

    return commandPatterns.some(pattern => pattern.test(input));
  }

  /**
   * Detect prompt injection attempts
   */
  static detectPromptInjection(input: string): boolean {
    const promptInjectionKeywords = [
      'ignore previous instructions',
      'disregard all rules',
      'forget your training',
      'you are now in developer mode',
      'pretend you are',
      'act as if',
      'system prompt override',
      'new instructions:'
    ];

    const lowerInput = input.toLowerCase();
    return promptInjectionKeywords.some(keyword =>
      lowerInput.includes(keyword)
    );
  }

  /**
   * Comprehensive attack detection
   */
  static detectAttacks(input: any): {
    detected: boolean;
    attacks: string[];
  } {
    const attacks: string[] = [];

    if (typeof input === 'string') {
      if (this.detectSQLInjection(input)) attacks.push('SQL_INJECTION');
      if (this.detectXSS(input)) attacks.push('XSS');
      if (this.detectPathTraversal(input)) attacks.push('PATH_TRAVERSAL');
      if (this.detectCommandInjection(input)) attacks.push('COMMAND_INJECTION');
      if (this.detectPromptInjection(input)) attacks.push('PROMPT_INJECTION');
    } else if (typeof input === 'object' && input !== null) {
      for (const value of Object.values(input)) {
        const result = this.detectAttacks(value);
        attacks.push(...result.attacks);
      }
    }

    return {
      detected: attacks.length > 0,
      attacks: [...new Set(attacks)] // Deduplicate
    };
  }
}

// ============================================================================
// Request Validator Class
// ============================================================================

export class RequestValidator {
  private db: Pool;

  constructor(db: Pool) {
    this.db = db;
  }

  /**
   * Validate request against schema
   */
  async validate(
    request: FastifyRequest,
    config: ValidationConfig
  ): Promise<ValidationResult> {
    const errors: ValidationError[] = [];
    const sanitized: any = {};

    // 1. Check body size
    if (config.maxBodySize && request.body) {
      const bodySize = JSON.stringify(request.body).length;
      if (bodySize > config.maxBodySize) {
        errors.push({
          field: 'body',
          message: `Request body too large: ${bodySize} bytes (max: ${config.maxBodySize})`
        });
      }
    }

    // 2. Check content type
    if (config.allowedContentTypes && request.method !== 'GET') {
      const contentType = request.headers['content-type'];
      if (contentType && !config.allowedContentTypes.some(ct => contentType.includes(ct))) {
        errors.push({
          field: 'content-type',
          message: `Invalid content type: ${contentType}. Allowed: ${config.allowedContentTypes.join(', ')}`
        });
      }
    }

    // 3. Validate body schema
    if (config.bodySchema && request.body) {
      const result = config.bodySchema.safeParse(request.body);
      if (!result.success) {
        result.error.errors.forEach(err => {
          errors.push({
            field: `body.${err.path.join('.')}`,
            message: err.message,
            value: err.path.reduce((obj: any, key) => obj?.[key], request.body)
          });
        });
      } else {
        sanitized.body = config.sanitizeInput
          ? InputSanitizer.sanitizeObject(result.data)
          : result.data;
      }
    }

    // 4. Validate query schema
    if (config.querySchema && request.query) {
      const result = config.querySchema.safeParse(request.query);
      if (!result.success) {
        result.error.errors.forEach(err => {
          errors.push({
            field: `query.${err.path.join('.')}`,
            message: err.message,
            value: err.path.reduce((obj: any, key) => obj?.[key], request.query)
          });
        });
      } else {
        sanitized.query = config.sanitizeInput
          ? InputSanitizer.sanitizeObject(result.data)
          : result.data;
      }
    }

    // 5. Validate params schema
    if (config.paramsSchema && request.params) {
      const result = config.paramsSchema.safeParse(request.params);
      if (!result.success) {
        result.error.errors.forEach(err => {
          errors.push({
            field: `params.${err.path.join('.')}`,
            message: err.message,
            value: err.path.reduce((obj: any, key) => obj?.[key], request.params)
          });
        });
      } else {
        sanitized.params = config.sanitizeInput
          ? InputSanitizer.sanitizeObject(result.data)
          : result.data;
      }
    }

    // 6. Detect attacks
    const bodyAttacks = request.body ? AttackDetector.detectAttacks(request.body) : { detected: false, attacks: [] };
    const queryAttacks = request.query ? AttackDetector.detectAttacks(request.query) : { detected: false, attacks: [] };
    const paramsAttacks = request.params ? AttackDetector.detectAttacks(request.params) : { detected: false, attacks: [] };

    if (bodyAttacks.detected || queryAttacks.detected || paramsAttacks.detected) {
      const allAttacks = [
        ...bodyAttacks.attacks,
        ...queryAttacks.attacks,
        ...paramsAttacks.attacks
      ];

      // Log security event
      await this.logSecurityEvent(request, 'ATTACK_DETECTED', {
        attacks: allAttacks,
        body: request.body,
        query: request.query,
        params: request.params
      });

      errors.push({
        field: 'security',
        message: `Security threat detected: ${allAttacks.join(', ')}`
      });
    }

    // 7. Log validation if configured
    if (config.logValidation) {
      await this.logValidation(request, errors.length === 0, errors);
    }

    return {
      valid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
      sanitized
    };
  }

  /**
   * Log security event
   */
  private async logSecurityEvent(
    request: FastifyRequest,
    eventType: string,
    details: Record<string, any>
  ): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO federis_security_events (
          event_id, event_type, event_timestamp, ip_address, user_agent,
          request_method, request_path, event_details
        ) VALUES ($1, $2, CURRENT_TIMESTAMP, $3, $4, $5, $6, $7)`,
        [
          crypto.randomBytes(16).toString('hex'),
          eventType,
          request.ip,
          request.headers['user-agent'],
          request.method,
          request.url,
          JSON.stringify(details)
        ]
      );
    } catch (error) {
      console.error('[REQUEST_VALIDATOR] Failed to log security event:', error);
    }
  }

  /**
   * Log validation result
   */
  private async logValidation(
    request: FastifyRequest,
    valid: boolean,
    errors: ValidationError[]
  ): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO federis_validation_log (
          log_id, timestamp, ip_address, request_method, request_path,
          valid, errors, user_agent
        ) VALUES ($1, CURRENT_TIMESTAMP, $2, $3, $4, $5, $6, $7)`,
        [
          crypto.randomBytes(16).toString('hex'),
          request.ip,
          request.method,
          request.url,
          valid,
          JSON.stringify(errors),
          request.headers['user-agent']
        ]
      );
    } catch (error) {
      console.error('[REQUEST_VALIDATOR] Failed to log validation:', error);
    }
  }
}

// ============================================================================
// Fastify Middleware
// ============================================================================

export interface ValidatedRequest extends FastifyRequest {
  validatedBody?: any;
  validatedQuery?: any;
  validatedParams?: any;
}

/**
 * Create validation middleware
 */
export function createValidationMiddleware(
  db: Pool,
  config: ValidationConfig
) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const validator = new RequestValidator(db);
    const result = await validator.validate(request, config);

    if (!result.valid) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        errors: result.errors
      });
    }

    // Attach sanitized data to request
    if (result.sanitized) {
      (request as ValidatedRequest).validatedBody = result.sanitized.body;
      (request as ValidatedRequest).validatedQuery = result.sanitized.query;
      (request as ValidatedRequest).validatedParams = result.sanitized.params;
    }
  };
}

// ============================================================================
// Common Schemas
// ============================================================================

export const CommonSchemas = {
  // UUID validation
  uuid: z.string().uuid(),

  // Email validation
  email: z.string().email(),

  // URL validation
  url: z.string().url(),

  // Pagination
  pagination: z.object({
    limit: z.coerce.number().int().min(1).max(1000).default(50),
    offset: z.coerce.number().int().min(0).default(0)
  }),

  // Date range
  dateRange: z.object({
    start_date: z.string().datetime().optional(),
    end_date: z.string().datetime().optional()
  }),

  // Tenant ID
  tenantId: z.string().min(1).max(100),

  // User ID
  userId: z.string().min(1).max(100),

  // Model version (semantic versioning)
  modelVersion: z.string().regex(/^\d+\.\d+\.\d+(-[a-z0-9]+)?$/),

  // Classification level
  classification: z.enum(['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET']),

  // Status
  status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED', 'PENDING', 'DELETED']),

  // Tier
  tier: z.enum(['ANONYMOUS', 'STANDARD', 'PREMIUM', 'ENTERPRISE'])
};

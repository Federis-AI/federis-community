import { createHmac, timingSafeEqual } from 'crypto';
import {
  S3Client,
  GetObjectLockConfigurationCommand,
  HeadObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { Readable } from 'stream';

/**
 * Audit verification engine for cryptographic integrity checking
 * Verifies hash chains, signatures, WORM compliance, and tampering detection
 */

export interface AuditEvent {
  id: string;
  timestamp: Date;
  eventType: string;
  userId?: string;
  resourceId?: string;
  action: string;
  previousHash?: string;
  currentHash: string;
  signature?: string;
  metadata?: Record<string, any>;
  sequenceNumber: number;
}

export interface VerificationResult {
  success: boolean;
  errors: VerificationError[];
  warnings: VerificationWarning[];
  eventsVerified: number;
  chainIntact: boolean;
  signaturesValid: boolean;
  wormCompliant: boolean;
  tamperingDetected: boolean;
}

export interface VerificationError {
  type: 'CHAIN_BREAK' | 'SIGNATURE_INVALID' | 'WORM_VIOLATION' | 'TAMPERING_DETECTED' | 'MISSING_EVENT';
  eventId?: string;
  message: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  timestamp: Date;
}

export interface VerificationWarning {
  type: 'TIMESTAMP_ANOMALY' | 'SEQUENCE_GAP' | 'RETENTION_EXPIRING';
  eventId?: string;
  message: string;
  timestamp: Date;
}

export interface IntegrityReport {
  jobId: string;
  generatedAt: Date;
  verificationPeriod: {
    start: Date;
    end: Date;
  };
  summary: {
    totalEvents: number;
    eventsVerified: number;
    chainIntegrity: 'INTACT' | 'BROKEN' | 'PARTIAL';
    signatureValidity: 'VALID' | 'INVALID' | 'PARTIAL';
    wormCompliance: 'COMPLIANT' | 'NON_COMPLIANT' | 'NOT_APPLICABLE';
    overallStatus: 'PASS' | 'FAIL' | 'WARNING';
  };
  findings: {
    errors: VerificationError[];
    warnings: VerificationWarning[];
  };
  chainAnalysis: {
    totalLinks: number;
    brokenLinks: number;
    firstEventId: string;
    lastEventId: string;
  };
  signatureAnalysis: {
    totalSignatures: number;
    validSignatures: number;
    invalidSignatures: number;
  };
  wormAnalysis?: {
    archivePath: string;
    retentionMode?: string;
    retentionUntil?: Date;
    legalHold?: boolean;
  };
  tamperingIndicators: {
    detected: boolean;
    indicators: TamperingIndicator[];
  };
  evidence: {
    hashChainSnapshot: string[];
    signatureSamples: string[];
    s3ObjectMetadata?: Record<string, any>;
  };
}

export interface TamperingIndicator {
  type: 'TIMESTAMP_REORDER' | 'HASH_MISMATCH' | 'SEQUENCE_GAP' | 'FUTURE_TIMESTAMP' | 'DUPLICATE_EVENT';
  eventId: string;
  description: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface VerificationJobConfig {
  startEventId?: string;
  endEventId?: string;
  startDate?: Date;
  endDate?: Date;
  checkWORM?: boolean;
  archivePath?: string;
  hmacSecret: string;
  maxTimestampSkew?: number; // milliseconds
}

export class AuditVerificationEngine {
  private s3Client: S3Client;
  private hmacSecret: string;
  private verificationJobs: Map<string, IntegrityReport>;

  constructor(
    s3Config?: { region?: string; endpoint?: string },
    hmacSecret?: string
  ) {
    this.s3Client = new S3Client({
      region: s3Config?.region || process.env.AWS_REGION || 'us-east-1',
      ...(s3Config?.endpoint && { endpoint: s3Config.endpoint }),
    });
    this.hmacSecret = hmacSecret || process.env.AUDIT_HMAC_SECRET || '';
    this.verificationJobs = new Map();
  }

  /**
   * Verify hash chain continuity between events
   * Each event's previousHash must match the previous event's currentHash
   */
  async verifyChainContinuity(
    startEventId: string,
    endEventId: string,
    events: AuditEvent[]
  ): Promise<{ valid: boolean; errors: VerificationError[] }> {
    const errors: VerificationError[] = [];

    // Sort events by sequence number
    const sortedEvents = [...events].sort((a, b) => a.sequenceNumber - b.sequenceNumber);

    // Find the start and end indices
    const startIdx = sortedEvents.findIndex(e => e.id === startEventId);
    const endIdx = sortedEvents.findIndex(e => e.id === endEventId);

    if (startIdx === -1) {
      errors.push({
        type: 'MISSING_EVENT',
        eventId: startEventId,
        message: `Start event ${startEventId} not found in event set`,
        severity: 'CRITICAL',
        timestamp: new Date(),
      });
      return { valid: false, errors };
    }

    if (endIdx === -1) {
      errors.push({
        type: 'MISSING_EVENT',
        eventId: endEventId,
        message: `End event ${endEventId} not found in event set`,
        severity: 'CRITICAL',
        timestamp: new Date(),
      });
      return { valid: false, errors };
    }

    // Verify chain links
    for (let i = startIdx + 1; i <= endIdx; i++) {
      const currentEvent = sortedEvents[i]!;
      const previousEvent = sortedEvents[i - 1]!;

      // Verify hash chain link
      if (currentEvent.previousHash !== previousEvent.currentHash) {
        errors.push({
          type: 'CHAIN_BREAK',
          eventId: currentEvent.id,
          message: `Hash chain broken at event ${currentEvent.id}. Expected previousHash ${previousEvent.currentHash} but got ${currentEvent.previousHash}`,
          severity: 'CRITICAL',
          timestamp: new Date(),
        });
      }

      // Verify computed hash matches stored hash
      const computedHash = this.computeEventHash(previousEvent);
      if (computedHash !== previousEvent.currentHash) {
        errors.push({
          type: 'TAMPERING_DETECTED',
          eventId: previousEvent.id,
          message: `Event ${previousEvent.id} hash mismatch. Computed ${computedHash} but stored ${previousEvent.currentHash}`,
          severity: 'CRITICAL',
          timestamp: new Date(),
        });
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Verify HMAC signatures on audit events
   */
  async verifySignatures(events: AuditEvent[]): Promise<{
    valid: boolean;
    totalChecked: number;
    validCount: number;
    errors: VerificationError[];
  }> {
    const errors: VerificationError[] = [];
    let validCount = 0;
    let totalChecked = 0;

    for (const event of events) {
      if (!event.signature) {
        continue; // Skip events without signatures
      }

      totalChecked++;
      const isValid = this.verifyEventSignature(event);

      if (isValid) {
        validCount++;
      } else {
        errors.push({
          type: 'SIGNATURE_INVALID',
          eventId: event.id,
          message: `HMAC signature verification failed for event ${event.id}`,
          severity: 'CRITICAL',
          timestamp: new Date(),
        });
      }
    }

    return {
      valid: errors.length === 0 && totalChecked > 0,
      totalChecked,
      validCount,
      errors,
    };
  }

  /**
   * Check S3 object lock retention status (WORM compliance)
   */
  async checkWORMStatus(archivePath: string): Promise<{
    compliant: boolean;
    retentionMode?: 'GOVERNANCE' | 'COMPLIANCE';
    retentionUntil?: Date;
    legalHold?: boolean;
    errors: VerificationError[];
    warnings: VerificationWarning[];
  }> {
    const errors: VerificationError[] = [];
    const warnings: VerificationWarning[] = [];

    try {
      // Parse S3 path (format: s3://bucket/key)
      const s3PathMatch = archivePath.match(/^s3:\/\/([^\/]+)\/(.+)$/);
      if (!s3PathMatch) {
        errors.push({
          type: 'WORM_VIOLATION',
          message: `Invalid S3 path format: ${archivePath}`,
          severity: 'HIGH',
          timestamp: new Date(),
        });
        return { compliant: false, errors, warnings };
      }

      const [, bucket, key] = s3PathMatch;

      // Check bucket-level object lock configuration
      try {
        const lockConfigCommand = new GetObjectLockConfigurationCommand({ Bucket: bucket });
        await this.s3Client.send(lockConfigCommand);
      } catch (error: any) {
        if (error.name === 'ObjectLockConfigurationNotFoundError') {
          errors.push({
            type: 'WORM_VIOLATION',
            message: `S3 bucket ${bucket} does not have Object Lock enabled`,
            severity: 'CRITICAL',
            timestamp: new Date(),
          });
          return { compliant: false, errors, warnings };
        }
        throw error;
      }

      // Check object-level retention
      const headCommand = new HeadObjectCommand({ Bucket: bucket, Key: key });
      const headResponse = await this.s3Client.send(headCommand);

      const retentionMode = headResponse.ObjectLockMode as 'GOVERNANCE' | 'COMPLIANCE' | undefined;
      const retentionUntil = headResponse.ObjectLockRetainUntilDate;
      const legalHold = headResponse.ObjectLockLegalHoldStatus === 'ON';

      // Verify WORM compliance
      if (!retentionMode && !legalHold) {
        errors.push({
          type: 'WORM_VIOLATION',
          message: `Object ${key} has no retention mode or legal hold set`,
          severity: 'CRITICAL',
          timestamp: new Date(),
        });
        return { compliant: false, retentionMode, retentionUntil, legalHold, errors, warnings };
      }

      // Warn if retention is expiring soon (within 30 days)
      if (retentionUntil) {
        const daysUntilExpiry = Math.floor(
          (retentionUntil.getTime() - Date.now()) / (1000 * 60 * 60 * 24)
        );
        if (daysUntilExpiry <= 30 && daysUntilExpiry > 0) {
          warnings.push({
            type: 'RETENTION_EXPIRING',
            message: `Object retention expires in ${daysUntilExpiry} days`,
            timestamp: new Date(),
          });
        }
      }

      return {
        compliant: true,
        retentionMode,
        retentionUntil,
        legalHold,
        errors,
        warnings,
      };
    } catch (error: any) {
      errors.push({
        type: 'WORM_VIOLATION',
        message: `Failed to check WORM status: ${error.message}`,
        severity: 'HIGH',
        timestamp: new Date(),
      });
      return { compliant: false, errors, warnings };
    }
  }

  /**
   * Detect tampering through timestamp anomalies and missing events
   */
  async detectTampering(
    events: AuditEvent[],
    maxTimestampSkew: number = 300000 // 5 minutes default
  ): Promise<{
    detected: boolean;
    indicators: TamperingIndicator[];
    warnings: VerificationWarning[];
  }> {
    const indicators: TamperingIndicator[] = [];
    const warnings: VerificationWarning[] = [];

    // Sort events by sequence number
    const sortedEvents = [...events].sort((a, b) => a.sequenceNumber - b.sequenceNumber);

    // Check for duplicate event IDs
    const seenIds = new Set<string>();
    for (const event of sortedEvents) {
      if (seenIds.has(event.id)) {
        indicators.push({
          type: 'DUPLICATE_EVENT',
          eventId: event.id,
          description: `Duplicate event ID detected: ${event.id}`,
          severity: 'CRITICAL',
        });
      }
      seenIds.add(event.id);
    }

    // Check for timestamp anomalies
    for (let i = 1; i < sortedEvents.length; i++) {
      const current = sortedEvents[i]!;
      const previous = sortedEvents[i - 1]!;

      // Check for timestamp reordering (current timestamp before previous)
      if (current.timestamp < previous.timestamp) {
        indicators.push({
          type: 'TIMESTAMP_REORDER',
          eventId: current.id,
          description: `Event ${current.id} timestamp (${current.timestamp.toISOString()}) is before previous event ${previous.id} (${previous.timestamp.toISOString()})`,
          severity: 'CRITICAL',
        });
      }

      // Check for future timestamps
      const now = new Date();
      if (current.timestamp > now) {
        indicators.push({
          type: 'FUTURE_TIMESTAMP',
          eventId: current.id,
          description: `Event ${current.id} has future timestamp: ${current.timestamp.toISOString()}`,
          severity: 'HIGH',
        });
      }

      // Check for excessive timestamp skew between sequential events
      const timeDiff = current.timestamp.getTime() - previous.timestamp.getTime();
      if (timeDiff < 0 || timeDiff > maxTimestampSkew) {
        warnings.push({
          type: 'TIMESTAMP_ANOMALY',
          eventId: current.id,
          message: `Unusual time gap between events ${previous.id} and ${current.id}: ${timeDiff}ms`,
          timestamp: new Date(),
        });
      }

      // Check for sequence gaps
      if (current.sequenceNumber !== previous.sequenceNumber + 1) {
        const gap = current.sequenceNumber - previous.sequenceNumber;
        indicators.push({
          type: 'SEQUENCE_GAP',
          eventId: current.id,
          description: `Sequence gap detected: ${gap - 1} events missing between ${previous.id} (${previous.sequenceNumber}) and ${current.id} (${current.sequenceNumber})`,
          severity: gap > 10 ? 'HIGH' : 'MEDIUM',
        });
      }
    }

    return {
      detected: indicators.length > 0,
      indicators,
      warnings,
    };
  }

  /**
   * Orchestrate full verification job
   */
  async runVerificationJob(
    events: AuditEvent[],
    config: VerificationJobConfig
  ): Promise<VerificationResult> {
    const allErrors: VerificationError[] = [];
    const allWarnings: VerificationWarning[] = [];

    // Determine start and end event IDs
    const sortedEvents = [...events].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    const startEventId = config.startEventId || sortedEvents[0]?.id;
    const endEventId = config.endEventId || sortedEvents[sortedEvents.length - 1]?.id;

    if (!startEventId || !endEventId) {
      return {
        success: false,
        errors: [{
          type: 'MISSING_EVENT',
          message: 'No events available for verification',
          severity: 'CRITICAL',
          timestamp: new Date(),
        }],
        warnings: [],
        eventsVerified: 0,
        chainIntact: false,
        signaturesValid: false,
        wormCompliant: false,
        tamperingDetected: false,
      };
    }

    // Filter events by date range if specified
    let filteredEvents = events;
    if (config.startDate || config.endDate) {
      filteredEvents = events.filter(e => {
        const inRange = (!config.startDate || e.timestamp >= config.startDate) &&
                       (!config.endDate || e.timestamp <= config.endDate);
        return inRange;
      });
    }

    // 1. Verify chain continuity
    const chainResult = await this.verifyChainContinuity(startEventId, endEventId, filteredEvents);
    allErrors.push(...chainResult.errors);

    // 2. Verify signatures
    const signatureResult = await this.verifySignatures(filteredEvents);
    allErrors.push(...signatureResult.errors);

    // 3. Check WORM status if configured
    let wormCompliant = false;
    if (config.checkWORM && config.archivePath) {
      const wormResult = await this.checkWORMStatus(config.archivePath);
      allErrors.push(...wormResult.errors);
      allWarnings.push(...wormResult.warnings);
      wormCompliant = wormResult.compliant;
    } else {
      wormCompliant = true; // Not applicable
    }

    // 4. Detect tampering
    const tamperingResult = await this.detectTampering(
      filteredEvents,
      config.maxTimestampSkew
    );
    allWarnings.push(...tamperingResult.warnings);

    // Convert tampering indicators to errors
    for (const indicator of tamperingResult.indicators) {
      allErrors.push({
        type: 'TAMPERING_DETECTED',
        eventId: indicator.eventId,
        message: indicator.description,
        severity: indicator.severity as 'CRITICAL' | 'HIGH' | 'MEDIUM',
        timestamp: new Date(),
      });
    }

    return {
      success: allErrors.length === 0,
      errors: allErrors,
      warnings: allWarnings,
      eventsVerified: filteredEvents.length,
      chainIntact: chainResult.valid,
      signaturesValid: signatureResult.valid,
      wormCompliant,
      tamperingDetected: tamperingResult.detected,
    };
  }

  /**
   * Generate comprehensive integrity report
   */
  async generateIntegrityReport(
    jobId: string,
    events: AuditEvent[],
    config: VerificationJobConfig
  ): Promise<IntegrityReport> {
    // Run verification job
    const result = await this.runVerificationJob(events, config);

    const sortedEvents = [...events].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    const firstEvent = sortedEvents[0];
    const lastEvent = sortedEvents[sortedEvents.length - 1];

    // Chain analysis
    const chainErrors = result.errors.filter(e => e.type === 'CHAIN_BREAK');
    const brokenLinks = chainErrors.length;

    // Signature analysis
    const signatureResult = await this.verifySignatures(events);

    // WORM analysis
    let wormAnalysis: IntegrityReport['wormAnalysis'];
    if (config.checkWORM && config.archivePath) {
      const wormResult = await this.checkWORMStatus(config.archivePath);
      wormAnalysis = {
        archivePath: config.archivePath,
        retentionMode: wormResult.retentionMode,
        retentionUntil: wormResult.retentionUntil,
        legalHold: wormResult.legalHold,
      };
    }

    // Tampering analysis
    const tamperingResult = await this.detectTampering(events, config.maxTimestampSkew);

    // Determine overall status
    const criticalErrors = result.errors.filter(e => e.severity === 'CRITICAL');
    const overallStatus = criticalErrors.length > 0 ? 'FAIL' :
                         (result.warnings.length > 0 ? 'WARNING' : 'PASS');

    const report: IntegrityReport = {
      jobId,
      generatedAt: new Date(),
      verificationPeriod: {
        start: config.startDate || firstEvent?.timestamp || new Date(),
        end: config.endDate || lastEvent?.timestamp || new Date(),
      },
      summary: {
        totalEvents: events.length,
        eventsVerified: result.eventsVerified,
        chainIntegrity: brokenLinks === 0 ? 'INTACT' : (brokenLinks === sortedEvents.length - 1 ? 'BROKEN' : 'PARTIAL'),
        signatureValidity: signatureResult.valid ? 'VALID' : (signatureResult.validCount > 0 ? 'PARTIAL' : 'INVALID'),
        wormCompliance: result.wormCompliant ? 'COMPLIANT' : (config.checkWORM ? 'NON_COMPLIANT' : 'NOT_APPLICABLE'),
        overallStatus,
      },
      findings: {
        errors: result.errors,
        warnings: result.warnings,
      },
      chainAnalysis: {
        totalLinks: sortedEvents.length - 1,
        brokenLinks,
        firstEventId: firstEvent?.id || '',
        lastEventId: lastEvent?.id || '',
      },
      signatureAnalysis: {
        totalSignatures: signatureResult.totalChecked,
        validSignatures: signatureResult.validCount,
        invalidSignatures: signatureResult.totalChecked - signatureResult.validCount,
      },
      wormAnalysis,
      tamperingIndicators: {
        detected: tamperingResult.detected,
        indicators: tamperingResult.indicators,
      },
      evidence: {
        hashChainSnapshot: sortedEvents.slice(0, 10).map(e => `${e.id}:${e.currentHash}`),
        signatureSamples: sortedEvents.slice(0, 5).filter(e => e.signature).map(e => e.signature!),
      },
    };

    // Store report
    this.verificationJobs.set(jobId, report);

    return report;
  }

  /**
   * Compute event hash for verification
   */
  private computeEventHash(event: AuditEvent): string {
    const payload = JSON.stringify({
      id: event.id,
      timestamp: event.timestamp.toISOString(),
      eventType: event.eventType,
      userId: event.userId,
      resourceId: event.resourceId,
      action: event.action,
      previousHash: event.previousHash,
      sequenceNumber: event.sequenceNumber,
      metadata: event.metadata,
    });

    return createHmac('sha256', this.hmacSecret)
      .update(payload)
      .digest('hex');
  }

  /**
   * Verify HMAC signature on an event
   */
  private verifyEventSignature(event: AuditEvent): boolean {
    if (!event.signature) {
      return false;
    }

    const computedSignature = this.computeEventHash(event);

    try {
      // Use timing-safe comparison
      const expectedBuffer = Buffer.from(event.signature, 'hex');
      const computedBuffer = Buffer.from(computedSignature, 'hex');

      if (expectedBuffer.length !== computedBuffer.length) {
        return false;
      }

      return timingSafeEqual(expectedBuffer, computedBuffer);
    } catch {
      return false;
    }
  }

  /**
   * Retrieve stored verification report
   */
  getVerificationReport(jobId: string): IntegrityReport | undefined {
    return this.verificationJobs.get(jobId);
  }

  /**
   * List all verification job IDs
   */
  listVerificationJobs(): string[] {
    return Array.from(this.verificationJobs.keys());
  }
}

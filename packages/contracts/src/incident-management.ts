import { z } from 'zod/v3';

/**
 * Incident Management Contracts
 *
 * Defines schemas for incident tracking, remediation, and blast radius analysis
 * in a multi-tenant sovereign cloud environment.
 */

// ============================================================================
// Enums and Constants
// ============================================================================

export const IncidentSeveritySchema = z.enum([
  'CRITICAL',
  'HIGH',
  'MEDIUM',
  'LOW',
]);

export type IncidentSeverity = z.infer<typeof IncidentSeveritySchema>;

export const IncidentTypeSchema = z.enum([
  'SOVEREIGNTY_VIOLATION',
  'POLICY_BREACH',
  'AUDIT_FAILURE',
  'PROVIDER_DEGRADED',
  'SECURITY_INCIDENT',
]);

export type IncidentType = z.infer<typeof IncidentTypeSchema>;

export const IncidentStatusSchema = z.enum([
  'OPEN',
  'INVESTIGATING',
  'REMEDIATION',
  'RESOLVED',
  'CLOSED',
]);

export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;

export const RemediationTaskStatusSchema = z.enum([
  'PENDING',
  'IN_PROGRESS',
  'BLOCKED',
  'COMPLETED',
  'CANCELLED',
]);

export type RemediationTaskStatus = z.infer<typeof RemediationTaskStatusSchema>;

// ============================================================================
// Remediation Task Schema
// ============================================================================

export const RemediationTaskSchema = z.object({
  taskId: z.string().uuid().describe('Unique identifier for the remediation task'),
  incidentId: z.string().uuid().describe('Parent incident identifier'),
  description: z.string().min(1).max(2000).describe('Detailed task description'),
  assignedTo: z.string().email().describe('Email of assigned engineer or team'),
  status: RemediationTaskStatusSchema.describe('Current task status'),
  priority: z.number().int().min(1).max(5).default(3).describe('Task priority (1=highest, 5=lowest)'),
  estimatedHours: z.number().positive().optional().describe('Estimated hours to complete'),
  actualHours: z.number().nonnegative().optional().describe('Actual hours spent'),
  createdAt: z.string().datetime().describe('Task creation timestamp'),
  startedAt: z.string().datetime().optional().describe('When work began'),
  completedAt: z.string().datetime().optional().describe('Task completion timestamp'),
  blockedReason: z.string().max(500).optional().describe('Reason if status is BLOCKED'),
  notes: z.string().max(5000).optional().describe('Additional task notes or comments'),
});

export type RemediationTask = z.infer<typeof RemediationTaskSchema>;

// ============================================================================
// Blast Radius Schema
// ============================================================================

export const BlastRadiusSchema = z.object({
  tenantsAffected: z.array(z.string()).describe('List of impacted tenant IDs'),
  servicesAffected: z.array(z.string()).describe('List of impacted service names'),
  estimatedImpact: z.object({
    userCount: z.number().int().nonnegative().describe('Estimated number of users affected'),
    dataVolume: z.number().nonnegative().optional().describe('Volume of data at risk (GB)'),
    downtime: z.number().nonnegative().optional().describe('Estimated downtime in minutes'),
    financialImpact: z.number().nonnegative().optional().describe('Estimated financial impact (USD)'),
    reputationScore: z.number().min(0).max(10).optional().describe('Reputation impact score (0-10)'),
  }).describe('Quantified impact assessment'),
  geographicScope: z.array(z.string()).optional().describe('Affected geographic regions or jurisdictions'),
  complianceFrameworks: z.array(z.string()).optional().describe('Compliance frameworks potentially violated'),
});

export type BlastRadius = z.infer<typeof BlastRadiusSchema>;

// ============================================================================
// Core Incident Schema
// ============================================================================

export const IncidentSchema = z.object({
  incidentId: z.string().uuid().describe('Unique incident identifier'),
  title: z.string().min(5).max(200).describe('Concise incident title'),
  description: z.string().min(10).max(10000).describe('Detailed incident description'),
  severity: IncidentSeveritySchema.describe('Incident severity level'),
  type: IncidentTypeSchema.describe('Classification of incident type'),
  status: IncidentStatusSchema.describe('Current incident status'),

  // Impact tracking
  impactedTenants: z.array(z.string()).describe('List of affected tenant IDs'),
  impactedServices: z.array(z.string()).describe('List of affected services'),
  blastRadius: BlastRadiusSchema.optional().describe('Detailed blast radius analysis'),

  // Audit correlation
  correlatedAuditEvents: z.array(z.string().uuid()).describe('Related audit event IDs'),
  correlatedAlerts: z.array(z.string().uuid()).optional().describe('Related monitoring alert IDs'),

  // Ownership and lifecycle
  owner: z.string().email().describe('Incident owner/manager email'),
  assignedTeam: z.string().optional().describe('Team responsible for resolution'),
  createdAt: z.string().datetime().describe('Incident creation timestamp'),
  detectedAt: z.string().datetime().optional().describe('When the incident was first detected'),
  acknowledgedAt: z.string().datetime().optional().describe('When incident was acknowledged'),
  resolvedAt: z.string().datetime().optional().describe('When incident was resolved'),
  closedAt: z.string().datetime().optional().describe('When incident was closed'),

  // Remediation
  remediationTasks: z.array(RemediationTaskSchema).describe('List of remediation tasks'),
  rootCause: z.string().max(5000).optional().describe('Identified root cause'),
  remediationSummary: z.string().max(5000).optional().describe('Summary of remediation actions'),
  preventiveMeasures: z.string().max(5000).optional().describe('Measures to prevent recurrence'),

  // Metadata
  tags: z.array(z.string()).optional().describe('Custom tags for categorization'),
  externalTicketId: z.string().optional().describe('Reference to external ticketing system'),
  slaViolated: z.boolean().default(false).describe('Whether SLA was violated'),
  postMortemRequired: z.boolean().default(false).describe('Whether post-mortem is required'),
  postMortemUrl: z.string().url().optional().describe('Link to post-mortem document'),

  // Communication
  notificationsSent: z.array(z.object({
    channel: z.enum(['EMAIL', 'SLACK', 'PAGERDUTY', 'SMS', 'WEBHOOK']),
    sentAt: z.string().datetime(),
    recipients: z.array(z.string()),
    subject: z.string().optional(),
  })).optional().describe('Record of notifications sent'),

  // Compliance
  complianceImpact: z.object({
    requiresRegulatorNotification: z.boolean().default(false),
    requiresCustomerNotification: z.boolean().default(false),
    gdprBreach: z.boolean().default(false),
    hipaaViolation: z.boolean().default(false),
    notificationDeadline: z.string().datetime().optional(),
  }).optional().describe('Compliance-related impact'),
});

export type Incident = z.infer<typeof IncidentSchema>;

// ============================================================================
// Request Schemas
// ============================================================================

export const IncidentCreateRequestSchema = z.object({
  title: z.string().min(5).max(200),
  description: z.string().min(10).max(10000),
  severity: IncidentSeveritySchema,
  type: IncidentTypeSchema,

  impactedTenants: z.array(z.string()).default([]),
  impactedServices: z.array(z.string()).default([]),

  owner: z.string().email(),
  assignedTeam: z.string().optional(),

  correlatedAuditEvents: z.array(z.string().uuid()).optional().default([]),
  correlatedAlerts: z.array(z.string().uuid()).optional().default([]),

  detectedAt: z.string().datetime().optional(),
  tags: z.array(z.string()).optional(),
  externalTicketId: z.string().optional(),

  // Optional blast radius at creation
  blastRadius: BlastRadiusSchema.optional(),

  // Auto-create initial remediation task
  initialRemediationTask: z.object({
    description: z.string().min(1).max(2000),
    assignedTo: z.string().email(),
    priority: z.number().int().min(1).max(5).default(1),
    estimatedHours: z.number().positive().optional(),
  }).optional(),
});

export type IncidentCreateRequest = z.infer<typeof IncidentCreateRequestSchema>;

export const IncidentUpdateRequestSchema = z.object({
  incidentId: z.string().uuid(),

  // Allow partial updates
  title: z.string().min(5).max(200).optional(),
  description: z.string().min(10).max(10000).optional(),
  severity: IncidentSeveritySchema.optional(),
  status: IncidentStatusSchema.optional(),

  impactedTenants: z.array(z.string()).optional(),
  impactedServices: z.array(z.string()).optional(),
  blastRadius: BlastRadiusSchema.optional(),

  owner: z.string().email().optional(),
  assignedTeam: z.string().optional(),

  correlatedAuditEvents: z.array(z.string().uuid()).optional(),
  correlatedAlerts: z.array(z.string().uuid()).optional(),

  acknowledgedAt: z.string().datetime().optional(),
  resolvedAt: z.string().datetime().optional(),
  closedAt: z.string().datetime().optional(),

  rootCause: z.string().max(5000).optional(),
  remediationSummary: z.string().max(5000).optional(),
  preventiveMeasures: z.string().max(5000).optional(),

  tags: z.array(z.string()).optional(),
  externalTicketId: z.string().optional(),
  slaViolated: z.boolean().optional(),
  postMortemRequired: z.boolean().optional(),
  postMortemUrl: z.string().url().optional(),

  complianceImpact: z.object({
    requiresRegulatorNotification: z.boolean().optional(),
    requiresCustomerNotification: z.boolean().optional(),
    gdprBreach: z.boolean().optional(),
    hipaaViolation: z.boolean().optional(),
    notificationDeadline: z.string().datetime().optional(),
  }).optional(),
});

export type IncidentUpdateRequest = z.infer<typeof IncidentUpdateRequestSchema>;

export const RemediationTaskCreateRequestSchema = z.object({
  incidentId: z.string().uuid(),
  description: z.string().min(1).max(2000),
  assignedTo: z.string().email(),
  priority: z.number().int().min(1).max(5).default(3),
  estimatedHours: z.number().positive().optional(),
  notes: z.string().max(5000).optional(),
});

export type RemediationTaskCreateRequest = z.infer<typeof RemediationTaskCreateRequestSchema>;

export const RemediationTaskUpdateRequestSchema = z.object({
  taskId: z.string().uuid(),
  description: z.string().min(1).max(2000).optional(),
  assignedTo: z.string().email().optional(),
  status: RemediationTaskStatusSchema.optional(),
  priority: z.number().int().min(1).max(5).optional(),
  estimatedHours: z.number().positive().optional(),
  actualHours: z.number().nonnegative().optional(),
  startedAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  blockedReason: z.string().max(500).optional(),
  notes: z.string().max(5000).optional(),
});

export type RemediationTaskUpdateRequest = z.infer<typeof RemediationTaskUpdateRequestSchema>;

// ============================================================================
// Query and Response Schemas
// ============================================================================

export const IncidentQuerySchema = z.object({
  incidentIds: z.array(z.string().uuid()).optional(),
  severity: z.array(IncidentSeveritySchema).optional(),
  type: z.array(IncidentTypeSchema).optional(),
  status: z.array(IncidentStatusSchema).optional(),

  owner: z.string().email().optional(),
  assignedTeam: z.string().optional(),

  tenantId: z.string().optional(),
  serviceName: z.string().optional(),

  createdAfter: z.string().datetime().optional(),
  createdBefore: z.string().datetime().optional(),
  resolvedAfter: z.string().datetime().optional(),
  resolvedBefore: z.string().datetime().optional(),

  tags: z.array(z.string()).optional(),
  slaViolated: z.boolean().optional(),
  postMortemRequired: z.boolean().optional(),

  /** Free text, matched against an incident's title, id and description. */
  search: z.string().trim().max(200).optional(),

  limit: z.number().int().min(1).max(1000).default(100),
  offset: z.number().int().min(0).default(0),
  sortBy: z.enum(['createdAt', 'severity', 'status', 'resolvedAt']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

export type IncidentQuery = z.infer<typeof IncidentQuerySchema>;

export const IncidentListResponseSchema = z.object({
  incidents: z.array(IncidentSchema),
  /** Incidents matching the filters, across every page. */
  total: z.number().int().nonnegative(),
  limit: z.number().int(),
  offset: z.number().int(),
  /** Figures over every incident the caller may see, whatever the filters and the page. */
  summary: z.object({
    total: z.number().int().nonnegative(),
    active: z.number().int().nonnegative().describe('Open, investigating or in remediation'),
    critical: z.number().int().nonnegative().describe('Critical incidents that are still active'),
    resolvedToday: z.number().int().nonnegative().describe('Resolved or closed in the last 24 hours'),
  }),
});

export type IncidentListResponse = z.infer<typeof IncidentListResponseSchema>;

export const IncidentStatsSchema = z.object({
  totalIncidents: z.number().int().nonnegative(),
  openIncidents: z.number().int().nonnegative(),
  criticalIncidents: z.number().int().nonnegative(),
  averageResolutionTime: z.number().nonnegative().describe('Average resolution time in minutes'),
  slaViolationRate: z.number().min(0).max(1).describe('Percentage of SLA violations (0-1)'),
  incidentsByType: z.record(IncidentTypeSchema, z.number().int().nonnegative()),
  incidentsBySeverity: z.record(IncidentSeveritySchema, z.number().int().nonnegative()),
  incidentsByStatus: z.record(IncidentStatusSchema, z.number().int().nonnegative()),
  topAffectedTenants: z.array(z.object({
    tenantId: z.string(),
    incidentCount: z.number().int().nonnegative(),
  })),
  topAffectedServices: z.array(z.object({
    serviceName: z.string(),
    incidentCount: z.number().int().nonnegative(),
  })),
});

export type IncidentStats = z.infer<typeof IncidentStatsSchema>;

// ============================================================================
// Notification Schemas
// ============================================================================

export const IncidentNotificationRequestSchema = z.object({
  incidentId: z.string().uuid(),
  channel: z.enum(['EMAIL', 'SLACK', 'PAGERDUTY', 'SMS', 'WEBHOOK']),
  recipients: z.array(z.string()),
  subject: z.string().max(200).optional(),
  message: z.string().max(5000).optional(),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).default('NORMAL'),
  includeBlastRadius: z.boolean().default(true),
  includeRemediationTasks: z.boolean().default(false),
});

export type IncidentNotificationRequest = z.infer<typeof IncidentNotificationRequestSchema>;

// ============================================================================
// Export all schemas
// ============================================================================

export const IncidentManagementSchemas = {
  // Core schemas
  IncidentSeveritySchema,
  IncidentTypeSchema,
  IncidentStatusSchema,
  RemediationTaskStatusSchema,
  RemediationTaskSchema,
  BlastRadiusSchema,
  IncidentSchema,

  // Request schemas
  IncidentCreateRequestSchema,
  IncidentUpdateRequestSchema,
  RemediationTaskCreateRequestSchema,
  RemediationTaskUpdateRequestSchema,

  // Query and response schemas
  IncidentQuerySchema,
  IncidentListResponseSchema,
  IncidentStatsSchema,

  // Notification schemas
  IncidentNotificationRequestSchema,
};

import { z } from 'zod/v3';

/**
 * Backup Target Types
 *
 * Defines the different types of systems/data that can be backed up
 */
export const BackupTargetTypeSchema = z.enum([
  'POSTGRES',
  'KEYCLOAK',
  'AUDIT_VAULT',
  'RETRIEVAL_INDEX',
]);

export type BackupTargetType = z.infer<typeof BackupTargetTypeSchema>;

/**
 * Backup Job Status
 *
 * Lifecycle states for backup operations
 */
export const BackupJobStatusSchema = z.enum([
  'PENDING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
]);

export type BackupJobStatus = z.infer<typeof BackupJobStatusSchema>;

/**
 * Backup Job
 *
 * Represents a single backup operation with timing, size, and retention metadata
 */
export const BackupJobSchema = z.object({
  jobId: z.string().uuid().describe('Unique identifier for the backup job'),
  targetType: BackupTargetTypeSchema.describe('Type of system being backed up'),
  status: BackupJobStatusSchema.describe('Current status of the backup job'),
  startedAt: z.string().datetime().describe('ISO timestamp when backup started'),
  completedAt: z.string().datetime().optional().describe('ISO timestamp when backup completed'),
  backupSize: z.number().int().nonnegative().optional().describe('Size of backup in bytes'),
  backupPath: z.string().optional().describe('Storage path or URI for the backup artifact'),
  rpoMinutes: z.number().int().nonnegative().describe('Recovery Point Objective in minutes'),
  retentionDays: z.number().int().positive().describe('Number of days to retain this backup'),
  errorMessage: z.string().optional().describe('Error details if backup failed'),
  metadata: z.record(z.string(), z.unknown()).optional().describe('Additional backup metadata'),
});

export type BackupJob = z.infer<typeof BackupJobSchema>;

/**
 * DR Drill Type
 *
 * Types of disaster recovery exercises
 */
export const DRDrillTypeSchema = z.enum([
  'RESTORE_TEST',
  'FAILOVER_TEST',
  'FULL_DR_SIMULATION',
  'RTO_VALIDATION',
  'RPO_VALIDATION',
]);

export type DRDrillType = z.infer<typeof DRDrillTypeSchema>;

/**
 * DR Drill Status
 *
 * Execution status for DR drills
 */
export const DRDrillStatusSchema = z.enum([
  'SCHEDULED',
  'IN_PROGRESS',
  'PASSED',
  'FAILED',
  'PARTIALLY_SUCCESSFUL',
  'CANCELLED',
]);

export type DRDrillStatus = z.infer<typeof DRDrillStatusSchema>;

/**
 * DR Drill Finding
 *
 * Individual issue or observation from a DR drill
 */
export const DRDrillFindingSchema = z.object({
  findingId: z.string().uuid().describe('Unique identifier for the finding'),
  severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO']).describe('Severity level'),
  category: z.enum([
    'DATA_LOSS',
    'RTO_EXCEEDED',
    'RPO_EXCEEDED',
    'INTEGRITY_ISSUE',
    'PROCEDURE_GAP',
    'CONFIGURATION_ERROR',
    'PERFORMANCE_DEGRADATION',
    'OTHER',
  ]).describe('Category of the finding'),
  title: z.string().min(1).max(200).describe('Brief title of the finding'),
  description: z.string().describe('Detailed description of the issue'),
  affectedComponent: z.string().optional().describe('System component affected'),
  remediationSteps: z.array(z.string()).optional().describe('Steps to remediate'),
  detectedAt: z.string().datetime().describe('When the finding was detected'),
});

export type DRDrillFinding = z.infer<typeof DRDrillFindingSchema>;

/**
 * DR Drill
 *
 * Disaster recovery drill/test execution record
 */
export const DRDrillSchema = z.object({
  drillId: z.string().uuid().describe('Unique identifier for the DR drill'),
  drillType: DRDrillTypeSchema.describe('Type of DR drill being executed'),
  status: DRDrillStatusSchema.describe('Current status of the drill'),
  executedAt: z.string().datetime().describe('ISO timestamp when drill was executed'),
  completedAt: z.string().datetime().optional().describe('ISO timestamp when drill completed'),
  rtoMinutes: z.number().int().nonnegative().optional().describe('Actual Recovery Time Objective achieved in minutes'),
  rpoMinutes: z.number().int().nonnegative().optional().describe('Actual Recovery Point Objective achieved in minutes'),
  targetRtoMinutes: z.number().int().nonnegative().describe('Target RTO to validate against'),
  targetRpoMinutes: z.number().int().nonnegative().describe('Target RPO to validate against'),
  findings: z.array(DRDrillFindingSchema).describe('Issues and observations from the drill'),
  targetSystems: z.array(BackupTargetTypeSchema).describe('Systems included in the drill'),
  executedBy: z.string().describe('User or system that initiated the drill'),
  notes: z.string().optional().describe('Additional notes about the drill'),
  metrics: z.record(z.string(), z.unknown()).optional().describe('Performance and validation metrics'),
});

export type DRDrill = z.infer<typeof DRDrillSchema>;

/**
 * Backup Schedule
 *
 * Defines automated backup scheduling and retention policies
 */
export const BackupScheduleSchema = z.object({
  scheduleId: z.string().uuid().describe('Unique identifier for the schedule'),
  targetType: BackupTargetTypeSchema.describe('Type of system to back up'),
  cronSchedule: z.string().describe('Cron expression for backup frequency'),
  retentionDays: z.number().int().positive().describe('Number of days to retain backups'),
  enabled: z.boolean().describe('Whether the schedule is active'),
  rpoMinutes: z.number().int().nonnegative().describe('Target Recovery Point Objective in minutes'),
  backupPath: z.string().optional().describe('Storage path or URI template for backups'),
  encryptionEnabled: z.boolean().default(true).describe('Whether backups should be encrypted'),
  compressionEnabled: z.boolean().default(true).describe('Whether backups should be compressed'),
  notifyOnFailure: z.boolean().default(true).describe('Send notifications on backup failure'),
  notificationChannels: z.array(z.string()).optional().describe('Notification channel identifiers'),
  tags: z.record(z.string(), z.string()).optional().describe('Metadata tags for organization'),
  createdAt: z.string().datetime().describe('When the schedule was created'),
  updatedAt: z.string().datetime().describe('When the schedule was last updated'),
  lastRunAt: z.string().datetime().optional().describe('When the last backup ran'),
  nextRunAt: z.string().datetime().optional().describe('When the next backup is scheduled'),
});

export type BackupSchedule = z.infer<typeof BackupScheduleSchema>;

/**
 * Backup Restore Request
 *
 * Request to restore from a backup
 */
export const BackupRestoreRequestSchema = z.object({
  restoreId: z.string().uuid().describe('Unique identifier for the restore operation'),
  jobId: z.string().uuid().describe('Backup job to restore from'),
  targetType: BackupTargetTypeSchema.describe('Type of system being restored'),
  restorePoint: z.string().datetime().describe('Point in time to restore to'),
  targetEnvironment: z.enum(['PRODUCTION', 'STAGING', 'DR', 'TEST']).describe('Environment to restore into'),
  verifyIntegrity: z.boolean().default(true).describe('Verify backup integrity before restore'),
  requestedBy: z.string().describe('User requesting the restore'),
  reason: z.string().describe('Reason for the restore'),
  approvedBy: z.string().optional().describe('User who approved the restore'),
  dryRun: z.boolean().default(false).describe('If true, validate without actually restoring'),
});

export type BackupRestoreRequest = z.infer<typeof BackupRestoreRequestSchema>;

/**
 * Backup Restore Status
 */
export const BackupRestoreStatusSchema = z.enum([
  'PENDING_APPROVAL',
  'APPROVED',
  'VALIDATING',
  'RESTORING',
  'COMPLETED',
  'FAILED',
  'ROLLED_BACK',
]);

export type BackupRestoreStatus = z.infer<typeof BackupRestoreStatusSchema>;

/**
 * Backup Restore Operation
 *
 * Tracks the execution of a restore operation
 */
export const BackupRestoreOperationSchema = z.object({
  restoreId: z.string().uuid().describe('Unique identifier for the restore operation'),
  jobId: z.string().uuid().describe('Source backup job'),
  status: BackupRestoreStatusSchema.describe('Current restore status'),
  startedAt: z.string().datetime().describe('When restore started'),
  completedAt: z.string().datetime().optional().describe('When restore completed'),
  restoredSize: z.number().int().nonnegative().optional().describe('Size of data restored in bytes'),
  verificationStatus: z.enum(['PENDING', 'PASSED', 'FAILED', 'SKIPPED']).optional().describe('Result of integrity verification'),
  errorMessage: z.string().optional().describe('Error details if restore failed'),
  rollbackRequired: z.boolean().default(false).describe('Whether rollback is needed'),
  metrics: z.record(z.string(), z.unknown()).optional().describe('Restore performance metrics'),
});

export type BackupRestoreOperation = z.infer<typeof BackupRestoreOperationSchema>;

/**
 * Backup Retention Policy
 *
 * Defines how long backups are kept
 */
export const BackupRetentionPolicySchema = z.object({
  policyId: z.string().uuid().describe('Unique identifier for the policy'),
  targetType: BackupTargetTypeSchema.describe('System type this policy applies to'),
  dailyRetentionDays: z.number().int().nonnegative().describe('Keep daily backups for N days'),
  weeklyRetentionWeeks: z.number().int().nonnegative().describe('Keep weekly backups for N weeks'),
  monthlyRetentionMonths: z.number().int().nonnegative().describe('Keep monthly backups for N months'),
  yearlyRetentionYears: z.number().int().nonnegative().describe('Keep yearly backups for N years'),
  minimumBackupsToKeep: z.number().int().positive().default(3).describe('Always keep at least N backups'),
  enabled: z.boolean().describe('Whether this policy is active'),
});

export type BackupRetentionPolicy = z.infer<typeof BackupRetentionPolicySchema>;

/**
 * Backup Health Status
 *
 * Overall health assessment of backup system
 */
export const BackupHealthStatusSchema = z.object({
  overall: z.enum(['HEALTHY', 'DEGRADED', 'CRITICAL', 'UNKNOWN']).describe('Overall system health'),
  lastSuccessfulBackup: z.record(BackupTargetTypeSchema, z.string().datetime()).describe('Last successful backup per target type'),
  failedJobsLast24h: z.number().int().nonnegative().describe('Number of failed jobs in last 24 hours'),
  oldestBackupAge: z.number().int().nonnegative().optional().describe('Age of oldest available backup in days'),
  storageUtilization: z.object({
    usedBytes: z.number().int().nonnegative().describe('Storage space used by backups'),
    totalBytes: z.number().int().positive().describe('Total available storage space'),
    percentUsed: z.number().min(0).max(100).describe('Percentage of storage used'),
  }).optional(),
  rpoCompliance: z.record(BackupTargetTypeSchema, z.boolean()).describe('Whether RPO is being met per target'),
  upcomingDrills: z.number().int().nonnegative().describe('Number of DR drills scheduled in next 30 days'),
  lastDrillDate: z.string().datetime().optional().describe('When the last DR drill was executed'),
  checkedAt: z.string().datetime().describe('When this health status was generated'),
});

export type BackupHealthStatus = z.infer<typeof BackupHealthStatusSchema>;

/**
 * Backup Configuration
 *
 * Global backup system configuration
 */
export const BackupConfigurationSchema = z.object({
  defaultRetentionDays: z.number().int().positive().default(30),
  defaultRpoMinutes: z.number().int().nonnegative().default(240),
  defaultRtoMinutes: z.number().int().nonnegative().default(60),
  encryptionAlgorithm: z.string().default('AES-256-GCM'),
  compressionAlgorithm: z.string().default('GZIP'),
  storageBackend: z.enum(['S3', 'GCS', 'AZURE_BLOB', 'LOCAL', 'NFS']).default('S3'),
  storageEndpoint: z.string().url().optional(),
  storageBucket: z.string().optional(),
  maxConcurrentBackups: z.number().int().positive().default(3),
  maxConcurrentRestores: z.number().int().positive().default(1),
  backupTimeout: z.number().int().positive().default(3600).describe('Backup timeout in seconds'),
  restoreTimeout: z.number().int().positive().default(7200).describe('Restore timeout in seconds'),
  enableAutoHealing: z.boolean().default(false).describe('Automatically retry failed backups'),
  drDrillFrequencyDays: z.number().int().positive().default(90).describe('How often to run DR drills'),
});

export type BackupConfiguration = z.infer<typeof BackupConfigurationSchema>;

/**
 * API Request/Response Types
 */

export const CreateBackupJobRequestSchema = BackupJobSchema.omit({
  jobId: true,
  status: true,
  startedAt: true,
  completedAt: true,
  backupSize: true,
});

export type CreateBackupJobRequest = z.infer<typeof CreateBackupJobRequestSchema>;

export const CreateBackupScheduleRequestSchema = BackupScheduleSchema.omit({
  scheduleId: true,
  createdAt: true,
  updatedAt: true,
  lastRunAt: true,
  nextRunAt: true,
});

export type CreateBackupScheduleRequest = z.infer<typeof CreateBackupScheduleRequestSchema>;

export const CreateDRDrillRequestSchema = DRDrillSchema.omit({
  drillId: true,
  status: true,
  completedAt: true,
  rtoMinutes: true,
  rpoMinutes: true,
  findings: true,
});

export type CreateDRDrillRequest = z.infer<typeof CreateDRDrillRequestSchema>;

export const ListBackupJobsQuerySchema = z.object({
  targetType: BackupTargetTypeSchema.optional(),
  status: BackupJobStatusSchema.optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  limit: z.number().int().positive().default(50),
  offset: z.number().int().nonnegative().default(0),
});

export type ListBackupJobsQuery = z.infer<typeof ListBackupJobsQuerySchema>;

export const ListDRDrillsQuerySchema = z.object({
  drillType: DRDrillTypeSchema.optional(),
  status: DRDrillStatusSchema.optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  limit: z.number().int().positive().default(50),
  offset: z.number().int().nonnegative().default(0),
});

export type ListDRDrillsQuery = z.infer<typeof ListDRDrillsQuerySchema>;

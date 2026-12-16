/**
 * Mock Data for Phase 6 - Advanced Observability & Analytics
 *
 * Includes:
 * - Metrics streams
 * - Custom dashboards
 * - Dashboard widgets
 * - Trace spans
 * - Service dependencies
 * - Performance profiles
 * - Bottlenecks
 * - Metric correlations
 * - Metric alerts
 */

// ============================================================================
// Metrics Streams
// ============================================================================

export interface MetricStream {
  stream_id: string;
  metric_name: string;
  metric_type: 'COUNTER' | 'GAUGE' | 'HISTOGRAM' | 'SUMMARY';
  value: number;
  unit?: string;
  dimensions: Record<string, string>;
  timestamp: string;
  service_name?: string;
  environment?: 'PRODUCTION' | 'STAGING' | 'DEVELOPMENT' | 'QA';
  tenant_id?: string;
}

export const mockMetricStreams: MetricStream[] = [
  {
    stream_id: 'metric-001',
    metric_name: 'cpu_usage',
    metric_type: 'GAUGE',
    value: 75.5,
    unit: 'percent',
    dimensions: { host: 'api-server-01', region: 'us-east-1' },
    timestamp: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    service_name: 'api-gateway',
    environment: 'PRODUCTION'
  },
  {
    stream_id: 'metric-002',
    metric_name: 'memory_usage',
    metric_type: 'GAUGE',
    value: 2048,
    unit: 'MB',
    dimensions: { host: 'api-server-01', region: 'us-east-1' },
    timestamp: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    service_name: 'api-gateway',
    environment: 'PRODUCTION'
  },
  {
    stream_id: 'metric-003',
    metric_name: 'request_count',
    metric_type: 'COUNTER',
    value: 15420,
    unit: 'requests',
    dimensions: { endpoint: '/api/query', status: '200' },
    timestamp: new Date(Date.now() - 1 * 60 * 1000).toISOString(),
    service_name: 'api-gateway',
    environment: 'PRODUCTION'
  },
  {
    stream_id: 'metric-004',
    metric_name: 'response_time',
    metric_type: 'HISTOGRAM',
    value: 145.3,
    unit: 'ms',
    dimensions: { endpoint: '/api/query', method: 'POST' },
    timestamp: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    service_name: 'api-gateway',
    environment: 'PRODUCTION'
  },
  {
    stream_id: 'metric-005',
    metric_name: 'error_rate',
    metric_type: 'GAUGE',
    value: 0.02,
    unit: 'percent',
    dimensions: { service: 'inference-engine', type: '5xx' },
    timestamp: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
    service_name: 'inference-engine',
    environment: 'PRODUCTION'
  },
  {
    stream_id: 'metric-006',
    metric_name: 'model_inference_latency',
    metric_type: 'HISTOGRAM',
    value: 850.2,
    unit: 'ms',
    dimensions: { model: 'bert-base', version: 'v2.1.0' },
    timestamp: new Date(Date.now() - 1 * 60 * 1000).toISOString(),
    service_name: 'inference-engine',
    environment: 'PRODUCTION'
  },
  {
    stream_id: 'metric-007',
    metric_name: 'db_connection_pool',
    metric_type: 'GAUGE',
    value: 45,
    unit: 'connections',
    dimensions: { pool: 'main', database: 'federis' },
    timestamp: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
    service_name: 'api-gateway',
    environment: 'PRODUCTION'
  },
  {
    stream_id: 'metric-008',
    metric_name: 'cache_hit_rate',
    metric_type: 'GAUGE',
    value: 87.5,
    unit: 'percent',
    dimensions: { cache: 'redis', region: 'us-east-1' },
    timestamp: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    service_name: 'cache-service',
    environment: 'PRODUCTION'
  }
];

// ============================================================================
// Custom Dashboards
// ============================================================================

export interface Dashboard {
  dashboard_id: string;
  name: string;
  description?: string;
  layout_config: {
    grid: { columns: number; rows: string };
    widgets: any[];
  };
  visibility: 'PRIVATE' | 'TEAM' | 'ORGANIZATION' | 'PUBLIC';
  starred: boolean;
  tags: string[];
  refresh_interval_seconds: number;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  tenant_id?: string;
}

export const mockDashboards: Dashboard[] = [
  {
    dashboard_id: 'dash-001',
    name: 'Platform Overview',
    description: 'High-level platform health and performance metrics',
    layout_config: {
      grid: { columns: 12, rows: 'auto' },
      widgets: []
    },
    visibility: 'ORGANIZATION',
    starred: true,
    tags: ['platform', 'overview', 'health'],
    refresh_interval_seconds: 30,
    created_by: 'admin',
    created_by_name: 'Platform Admin',
    created_at: '2026-06-01T10:00:00Z',
    updated_at: '2026-06-12T14:30:00Z'
  },
  {
    dashboard_id: 'dash-002',
    name: 'Model Performance',
    description: 'AI model metrics and inference performance',
    layout_config: {
      grid: { columns: 12, rows: 'auto' },
      widgets: []
    },
    visibility: 'TEAM',
    starred: true,
    tags: ['models', 'inference', 'performance'],
    refresh_interval_seconds: 60,
    created_by: 'mlops',
    created_by_name: 'MLOps Engineer',
    created_at: '2026-06-05T09:00:00Z',
    updated_at: '2026-06-11T16:45:00Z'
  },
  {
    dashboard_id: 'dash-003',
    name: 'API Performance',
    description: 'API gateway latency, throughput, and error rates',
    layout_config: {
      grid: { columns: 12, rows: 'auto' },
      widgets: []
    },
    visibility: 'ORGANIZATION',
    starred: false,
    tags: ['api', 'gateway', 'performance'],
    refresh_interval_seconds: 15,
    created_by: 'devops',
    created_by_name: 'DevOps Lead',
    created_at: '2026-06-03T11:30:00Z',
    updated_at: '2026-06-10T13:20:00Z'
  },
  {
    dashboard_id: 'dash-004',
    name: 'Database Health',
    description: 'Database connections, query performance, and resource usage',
    layout_config: {
      grid: { columns: 12, rows: 'auto' },
      widgets: []
    },
    visibility: 'TEAM',
    starred: false,
    tags: ['database', 'postgres', 'health'],
    refresh_interval_seconds: 60,
    created_by: 'dba',
    created_by_name: 'Database Admin',
    created_at: '2026-06-07T08:15:00Z',
    updated_at: '2026-06-12T10:00:00Z'
  },
  {
    dashboard_id: 'dash-005',
    name: 'Security Overview',
    description: 'Authentication, authorization, and security events',
    layout_config: {
      grid: { columns: 12, rows: 'auto' },
      widgets: []
    },
    visibility: 'PRIVATE',
    starred: true,
    tags: ['security', 'auth', 'compliance'],
    refresh_interval_seconds: 30,
    created_by: 'security',
    created_by_name: 'Security Officer',
    created_at: '2026-06-02T14:00:00Z',
    updated_at: '2026-06-12T09:30:00Z'
  }
];

// ============================================================================
// Dashboard Widgets
// ============================================================================

export interface DashboardWidget {
  widget_id: string;
  dashboard_id: string;
  widget_type: string;
  title: string;
  position: { x: number; y: number; w: number; h: number };
  query_config: any;
  display_config: any;
  thresholds: Array<{ value: number; color: string; label?: string }>;
  sort_order: number;
}

export const mockDashboardWidgets: DashboardWidget[] = [
  {
    widget_id: 'widget-001',
    dashboard_id: 'dash-001',
    widget_type: 'LINE_CHART',
    title: 'CPU Usage Over Time',
    position: { x: 0, y: 0, w: 6, h: 4 },
    query_config: {
      metric_name: 'cpu_usage',
      aggregation: 'avg',
      time_range: { type: 'relative', value: '1h' }
    },
    display_config: {
      colors: ['#3b82f6'],
      axis_labels: { x: 'Time', y: 'CPU (%)' },
      legend: true
    },
    thresholds: [
      { value: 80, color: '#f59e0b', label: 'Warning' },
      { value: 90, color: '#ef4444', label: 'Critical' }
    ],
    sort_order: 1
  },
  {
    widget_id: 'widget-002',
    dashboard_id: 'dash-001',
    widget_type: 'GAUGE',
    title: 'Memory Usage',
    position: { x: 6, y: 0, w: 3, h: 4 },
    query_config: {
      metric_name: 'memory_usage',
      aggregation: 'current'
    },
    display_config: {
      min: 0,
      max: 4096,
      unit: 'MB'
    },
    thresholds: [
      { value: 3072, color: '#f59e0b' },
      { value: 3686, color: '#ef4444' }
    ],
    sort_order: 2
  },
  {
    widget_id: 'widget-003',
    dashboard_id: 'dash-001',
    widget_type: 'COUNTER',
    title: 'Total Requests',
    position: { x: 9, y: 0, w: 3, h: 2 },
    query_config: {
      metric_name: 'request_count',
      aggregation: 'sum'
    },
    display_config: {
      format: 'number',
      suffix: ' req'
    },
    thresholds: [],
    sort_order: 3
  },
  {
    widget_id: 'widget-004',
    dashboard_id: 'dash-002',
    widget_type: 'LINE_CHART',
    title: 'Model Inference Latency',
    position: { x: 0, y: 0, w: 12, h: 4 },
    query_config: {
      metric_name: 'model_inference_latency',
      aggregation: 'p95',
      time_range: { type: 'relative', value: '6h' }
    },
    display_config: {
      colors: ['#8b5cf6', '#ec4899'],
      axis_labels: { x: 'Time', y: 'Latency (ms)' },
      legend: true
    },
    thresholds: [
      { value: 1000, color: '#f59e0b' },
      { value: 2000, color: '#ef4444' }
    ],
    sort_order: 1
  }
];

// ============================================================================
// Trace Spans
// ============================================================================

export interface TraceSpan {
  span_id: string;
  trace_id: string;
  parent_span_id?: string;
  service_name: string;
  operation_name: string;
  span_kind: 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER' | 'INTERNAL';
  start_time: string;
  end_time: string;
  duration_ms: number;
  status_code: 'OK' | 'ERROR' | 'UNSET';
  status_message?: string;
  attributes: Record<string, any>;
  events: Array<{ timestamp: string; name: string; attributes?: Record<string, any> }>;
  links: Array<{ trace_id: string; span_id: string }>;
}

export const mockTraceSpans: TraceSpan[] = [
  {
    span_id: 'span-001',
    trace_id: 'trace-001',
    service_name: 'api-gateway',
    operation_name: 'POST /api/query',
    span_kind: 'SERVER',
    start_time: '2026-06-12T14:30:00.000Z',
    end_time: '2026-06-12T14:30:01.250Z',
    duration_ms: 1250,
    status_code: 'OK',
    attributes: {
      'http.method': 'POST',
      'http.url': '/api/query',
      'http.status_code': 200,
      'user.id': 'user-123'
    },
    events: [
      { timestamp: '2026-06-12T14:30:00.100Z', name: 'request_received' },
      { timestamp: '2026-06-12T14:30:01.200Z', name: 'response_sent' }
    ],
    links: []
  },
  {
    span_id: 'span-002',
    trace_id: 'trace-001',
    parent_span_id: 'span-001',
    service_name: 'policy-engine',
    operation_name: 'evaluate_policy',
    span_kind: 'INTERNAL',
    start_time: '2026-06-12T14:30:00.050Z',
    end_time: '2026-06-12T14:30:00.150Z',
    duration_ms: 100,
    status_code: 'OK',
    attributes: {
      'policy.id': 'policy-rbac-001',
      'policy.outcome': 'ALLOW'
    },
    events: [],
    links: []
  },
  {
    span_id: 'span-003',
    trace_id: 'trace-001',
    parent_span_id: 'span-001',
    service_name: 'retrieval-service',
    operation_name: 'search_documents',
    span_kind: 'CLIENT',
    start_time: '2026-06-12T14:30:00.200Z',
    end_time: '2026-06-12T14:30:00.650Z',
    duration_ms: 450,
    status_code: 'OK',
    attributes: {
      'search.query': 'sovereign AI policy',
      'search.results': 5
    },
    events: [],
    links: []
  },
  {
    span_id: 'span-004',
    trace_id: 'trace-001',
    parent_span_id: 'span-001',
    service_name: 'inference-engine',
    operation_name: 'generate_response',
    span_kind: 'CLIENT',
    start_time: '2026-06-12T14:30:00.700Z',
    end_time: '2026-06-12T14:30:01.200Z',
    duration_ms: 500,
    status_code: 'OK',
    attributes: {
      'model.name': 'mistral-7b',
      'model.version': 'v2.1.0',
      'tokens.input': 150,
      'tokens.output': 200
    },
    events: [],
    links: []
  }
];

// ============================================================================
// Service Dependencies
// ============================================================================

export interface ServiceDependency {
  dependency_id: string;
  from_service: string;
  to_service: string;
  operation_name?: string;
  call_count: number;
  error_count: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  p99_latency_ms: number;
  last_call_at: string;
}

export const mockServiceDependencies: ServiceDependency[] = [
  {
    dependency_id: 'dep-001',
    from_service: 'api-gateway',
    to_service: 'policy-engine',
    operation_name: 'evaluate_policy',
    call_count: 15420,
    error_count: 5,
    avg_latency_ms: 95,
    p95_latency_ms: 180,
    p99_latency_ms: 250,
    last_call_at: '2026-06-12T14:35:00Z'
  },
  {
    dependency_id: 'dep-002',
    from_service: 'api-gateway',
    to_service: 'retrieval-service',
    operation_name: 'search_documents',
    call_count: 12300,
    error_count: 12,
    avg_latency_ms: 420,
    p95_latency_ms: 850,
    p99_latency_ms: 1200,
    last_call_at: '2026-06-12T14:34:50Z'
  },
  {
    dependency_id: 'dep-003',
    from_service: 'api-gateway',
    to_service: 'inference-engine',
    operation_name: 'generate_response',
    call_count: 11800,
    error_count: 23,
    avg_latency_ms: 850,
    p95_latency_ms: 1500,
    p99_latency_ms: 2200,
    last_call_at: '2026-06-12T14:35:10Z'
  },
  {
    dependency_id: 'dep-004',
    from_service: 'retrieval-service',
    to_service: 'vector-db',
    operation_name: 'semantic_search',
    call_count: 12300,
    error_count: 8,
    avg_latency_ms: 320,
    p95_latency_ms: 650,
    p99_latency_ms: 900,
    last_call_at: '2026-06-12T14:34:55Z'
  },
  {
    dependency_id: 'dep-005',
    from_service: 'inference-engine',
    to_service: 'model-runtime',
    operation_name: 'predict',
    call_count: 11800,
    error_count: 15,
    avg_latency_ms: 780,
    p95_latency_ms: 1400,
    p99_latency_ms: 2000,
    last_call_at: '2026-06-12T14:35:08Z'
  }
];

// ============================================================================
// Performance Profiles
// ============================================================================

export interface PerformanceProfile {
  profile_id: string;
  service_name: string;
  operation_name: string;
  profile_type: 'CPU' | 'MEMORY' | 'IO' | 'NETWORK' | 'MIXED';
  profiling_duration_seconds: number;
  flame_graph_data: any;
  hotspots: Array<{
    function_name: string;
    file?: string;
    line_number?: number;
    percentage: number;
    samples: number;
  }>;
  cpu_usage_percent?: number;
  memory_usage_mb?: number;
  gc_time_ms?: number;
  thread_count?: number;
  profiled_at: string;
}

export const mockPerformanceProfiles: PerformanceProfile[] = [
  {
    profile_id: 'profile-001',
    service_name: 'inference-engine',
    operation_name: 'generate_response',
    profile_type: 'CPU',
    profiling_duration_seconds: 60,
    flame_graph_data: {
      name: 'root',
      value: 100,
      children: [
        {
          name: 'model.forward',
          value: 65,
          children: [
            { name: 'attention_layer', value: 40 },
            { name: 'feed_forward', value: 25 }
          ]
        },
        { name: 'tokenizer.encode', value: 15 },
        { name: 'tokenizer.decode', value: 10 },
        { name: 'other', value: 10 }
      ]
    },
    hotspots: [
      {
        function_name: 'attention_layer.forward',
        file: 'model/attention.py',
        line_number: 145,
        percentage: 40.0,
        samples: 24000
      },
      {
        function_name: 'feed_forward.compute',
        file: 'model/layers.py',
        line_number: 87,
        percentage: 25.0,
        samples: 15000
      },
      {
        function_name: 'tokenizer.encode',
        file: 'tokenizer/base.py',
        line_number: 203,
        percentage: 15.0,
        samples: 9000
      }
    ],
    cpu_usage_percent: 85.3,
    memory_usage_mb: 4096,
    gc_time_ms: 125,
    thread_count: 8,
    profiled_at: '2026-06-12T14:00:00Z'
  }
];

// ============================================================================
// Bottlenecks
// ============================================================================

export interface Bottleneck {
  bottleneck_id: string;
  service_name: string;
  operation_name: string;
  bottleneck_type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  description: string;
  impact_latency_ms: number;
  impact_percentage: number;
  affected_traces: number;
  root_cause: any;
  recommendations: string[];
  status: 'OPEN' | 'INVESTIGATING' | 'RESOLVED' | 'IGNORED';
  detected_at: string;
  resolved_at?: string;
}

export const mockBottlenecks: Bottleneck[] = [
  {
    bottleneck_id: 'bottleneck-001',
    service_name: 'retrieval-service',
    operation_name: 'search_documents',
    bottleneck_type: 'SLOW_DATABASE_QUERY',
    severity: 'HIGH',
    description: 'Vector similarity search taking 350ms on average',
    impact_latency_ms: 350,
    impact_percentage: 65.0,
    affected_traces: 8450,
    root_cause: {
      query: 'SELECT * FROM embeddings WHERE...',
      missing_index: 'embeddings_vector_idx',
      table_size: '2.5GB'
    },
    recommendations: [
      'Add vector index on embeddings table',
      'Consider using HNSW index for faster similarity search',
      'Implement result caching for frequent queries'
    ],
    status: 'INVESTIGATING',
    detected_at: '2026-06-12T10:00:00Z'
  },
  {
    bottleneck_id: 'bottleneck-002',
    service_name: 'inference-engine',
    operation_name: 'generate_response',
    bottleneck_type: 'CPU_BOUND',
    severity: 'MEDIUM',
    description: 'Model inference consuming 85% CPU time',
    impact_latency_ms: 680,
    impact_percentage: 80.0,
    affected_traces: 11200,
    root_cause: {
      model_size: '7B parameters',
      batch_size: 1,
      gpu_utilization: 'Not enabled'
    },
    recommendations: [
      'Enable GPU acceleration',
      'Implement dynamic batching',
      'Consider model quantization for faster inference'
    ],
    status: 'OPEN',
    detected_at: '2026-06-12T12:30:00Z'
  },
  {
    bottleneck_id: 'bottleneck-003',
    service_name: 'api-gateway',
    operation_name: 'authenticate_request',
    bottleneck_type: 'EXTERNAL_API_CALL',
    severity: 'LOW',
    description: 'JWT verification calling external JWKS endpoint',
    impact_latency_ms: 45,
    impact_percentage: 15.0,
    affected_traces: 15420,
    root_cause: {
      endpoint: 'https://auth.example.com/.well-known/jwks.json',
      cache_ttl: 0,
      avg_latency: 45
    },
    recommendations: [
      'Cache JWKS keys with 1-hour TTL',
      'Implement local key rotation',
      'Use connection pooling for external calls'
    ],
    status: 'RESOLVED',
    detected_at: '2026-06-11T08:00:00Z',
    resolved_at: '2026-06-11T16:30:00Z'
  }
];

// ============================================================================
// Metric Correlations
// ============================================================================

export interface MetricCorrelation {
  correlation_id: string;
  metric_a: string;
  metric_b: string;
  correlation_coefficient: number;
  correlation_type: 'POSITIVE' | 'NEGATIVE' | 'NONE';
  confidence_level: number;
  sample_size: number;
  time_window_start: string;
  time_window_end: string;
  lag_seconds: number;
  causality_direction?: string;
}

export const mockMetricCorrelations: MetricCorrelation[] = [
  {
    correlation_id: 'corr-001',
    metric_a: 'cpu_usage',
    metric_b: 'response_time',
    correlation_coefficient: 0.85,
    correlation_type: 'POSITIVE',
    confidence_level: 0.95,
    sample_size: 1440,
    time_window_start: '2026-06-11T14:00:00Z',
    time_window_end: '2026-06-12T14:00:00Z',
    lag_seconds: 0,
    causality_direction: 'A_CAUSES_B'
  },
  {
    correlation_id: 'corr-002',
    metric_a: 'error_rate',
    metric_b: 'cache_hit_rate',
    correlation_coefficient: -0.72,
    correlation_type: 'NEGATIVE',
    confidence_level: 0.90,
    sample_size: 1440,
    time_window_start: '2026-06-11T14:00:00Z',
    time_window_end: '2026-06-12T14:00:00Z',
    lag_seconds: 60,
    causality_direction: 'B_CAUSES_A'
  },
  {
    correlation_id: 'corr-003',
    metric_a: 'memory_usage',
    metric_b: 'model_inference_latency',
    correlation_coefficient: 0.68,
    correlation_type: 'POSITIVE',
    confidence_level: 0.88,
    sample_size: 1440,
    time_window_start: '2026-06-11T14:00:00Z',
    time_window_end: '2026-06-12T14:00:00Z',
    lag_seconds: 0,
    causality_direction: 'BIDIRECTIONAL'
  }
];

// ============================================================================
// Metric Alerts
// ============================================================================

export interface MetricAlert {
  alert_id: string;
  name: string;
  metric_name: string;
  condition: 'ABOVE' | 'BELOW' | 'EQUALS' | 'NOT_EQUALS' | 'CHANGE_RATE' | 'MISSING_DATA';
  threshold_value?: number;
  threshold_percentage?: number;
  evaluation_window_seconds: number;
  cooldown_seconds: number;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  enabled: boolean;
  notification_channels: string[];
  last_triggered_at?: string;
  trigger_count: number;
  created_by: string;
  created_at: string;
}

export const mockMetricAlerts: MetricAlert[] = [
  {
    alert_id: 'alert-001',
    name: 'High CPU Usage',
    metric_name: 'cpu_usage',
    condition: 'ABOVE',
    threshold_value: 85,
    evaluation_window_seconds: 300,
    cooldown_seconds: 600,
    severity: 'HIGH',
    enabled: true,
    notification_channels: ['slack', 'pagerduty'],
    last_triggered_at: '2026-06-12T13:45:00Z',
    trigger_count: 3,
    created_by: 'devops',
    created_at: '2026-06-01T10:00:00Z'
  },
  {
    alert_id: 'alert-002',
    name: 'Model Latency Spike',
    metric_name: 'model_inference_latency',
    condition: 'ABOVE',
    threshold_value: 2000,
    evaluation_window_seconds: 180,
    cooldown_seconds: 300,
    severity: 'CRITICAL',
    enabled: true,
    notification_channels: ['pagerduty', 'email'],
    last_triggered_at: '2026-06-11T22:30:00Z',
    trigger_count: 1,
    created_by: 'mlops',
    created_at: '2026-06-05T14:00:00Z'
  },
  {
    alert_id: 'alert-003',
    name: 'Error Rate Elevated',
    metric_name: 'error_rate',
    condition: 'ABOVE',
    threshold_value: 1.0,
    evaluation_window_seconds: 60,
    cooldown_seconds: 180,
    severity: 'MEDIUM',
    enabled: true,
    notification_channels: ['slack'],
    trigger_count: 0,
    created_by: 'devops',
    created_at: '2026-06-03T09:00:00Z'
  },
  {
    alert_id: 'alert-004',
    name: 'Cache Hit Rate Low',
    metric_name: 'cache_hit_rate',
    condition: 'BELOW',
    threshold_value: 70,
    evaluation_window_seconds: 600,
    cooldown_seconds: 900,
    severity: 'LOW',
    enabled: true,
    notification_channels: ['slack'],
    trigger_count: 0,
    created_by: 'backend-team',
    created_at: '2026-06-07T11:30:00Z'
  }
];

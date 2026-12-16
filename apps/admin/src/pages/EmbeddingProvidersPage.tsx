/**
 * Embedding Providers Page
 *
 * Manages embedding provider configurations, routing policies, benchmarks,
 * and connectivity health checks for the platform's vector embedding pipeline.
 */

import { useState } from "react";

// ============================================================================
// TYPE DEFINITIONS
// ============================================================================

type ProviderStatus = "ACTIVE" | "DEGRADED" | "INACTIVE";

type EmbeddingProvider = {
  id: string;
  name: string;
  model: string;
  status: ProviderStatus;
  endpoint: string;
  dimensions: number;
  requestsPerDay: number;
  avgLatencyMs: number;
  costPer1KTokens: number;
  lastHealthCheck: string;
  uptime: number;
};

type RoutingPolicy = {
  id: string;
  tenant: string;
  useCase: string;
  primaryProvider: string;
  fallbackProvider: string;
  enabled: boolean;
};

type BenchmarkResult = {
  provider: string;
  latencyP50: number;
  latencyP95: number;
  latencyP99: number;
  qualityScore: number;
  throughput: number;
  costEfficiency: number;
};

type ConnectivityCheck = {
  providerId: string;
  status: "SUCCESS" | "FAILED" | "TIMEOUT";
  latencyMs: number;
  message: string;
  timestamp: string;
};

// ============================================================================
// MOCK DATA
// ============================================================================

const mockProviders: EmbeddingProvider[] = [
  {
    id: "prov-001",
    name: "OpenAI ada-002",
    model: "text-embedding-ada-002",
    status: "ACTIVE",
    endpoint: "https://api.openai.com/v1/embeddings",
    dimensions: 1536,
    requestsPerDay: 45200,
    avgLatencyMs: 42,
    costPer1KTokens: 0.0001,
    lastHealthCheck: new Date(Date.now() - 60000).toISOString(),
    uptime: 99.97
  },
  {
    id: "prov-002",
    name: "Cohere embed-v3",
    model: "embed-english-v3.0",
    status: "ACTIVE",
    endpoint: "https://api.cohere.ai/v1/embed",
    dimensions: 1024,
    requestsPerDay: 28400,
    avgLatencyMs: 38,
    costPer1KTokens: 0.0001,
    lastHealthCheck: new Date(Date.now() - 120000).toISOString(),
    uptime: 99.91
  },
  {
    id: "prov-003",
    name: "Local vLLM",
    model: "bge-large-en-v1.5",
    status: "DEGRADED",
    endpoint: "http://vllm-cluster.internal:8000/embed",
    dimensions: 1024,
    requestsPerDay: 12800,
    avgLatencyMs: 85,
    costPer1KTokens: 0.00002,
    lastHealthCheck: new Date(Date.now() - 300000).toISOString(),
    uptime: 97.2
  },
  {
    id: "prov-004",
    name: "HuggingFace",
    model: "sentence-transformers/all-MiniLM-L6-v2",
    status: "INACTIVE",
    endpoint: "https://api-inference.huggingface.co/models/sentence-transformers/all-MiniLM-L6-v2",
    dimensions: 384,
    requestsPerDay: 0,
    avgLatencyMs: 0,
    costPer1KTokens: 0.00005,
    lastHealthCheck: new Date(Date.now() - 86400000).toISOString(),
    uptime: 0
  }
];

const mockRoutingPolicies: RoutingPolicy[] = [
  { id: "rp-001", tenant: "BharatGov", useCase: "Document Search", primaryProvider: "OpenAI ada-002", fallbackProvider: "Cohere embed-v3", enabled: true },
  { id: "rp-002", tenant: "BharatGov", useCase: "Code Similarity", primaryProvider: "Local vLLM", fallbackProvider: "OpenAI ada-002", enabled: true },
  { id: "rp-003", tenant: "DefenseForce", useCase: "Classified Docs", primaryProvider: "Local vLLM", fallbackProvider: "Cohere embed-v3", enabled: true },
  { id: "rp-004", tenant: "HealthNet", useCase: "Patient Records", primaryProvider: "Cohere embed-v3", fallbackProvider: "OpenAI ada-002", enabled: true },
  { id: "rp-005", tenant: "FinanceOrg", useCase: "Transaction Analysis", primaryProvider: "OpenAI ada-002", fallbackProvider: "Local vLLM", enabled: false }
];

const mockBenchmarks: BenchmarkResult[] = [
  { provider: "OpenAI ada-002", latencyP50: 35, latencyP95: 62, latencyP99: 120, qualityScore: 92, throughput: 850, costEfficiency: 78 },
  { provider: "Cohere embed-v3", latencyP50: 30, latencyP95: 55, latencyP99: 98, qualityScore: 90, throughput: 920, costEfficiency: 82 },
  { provider: "Local vLLM", latencyP50: 65, latencyP95: 140, latencyP99: 250, qualityScore: 88, throughput: 420, costEfficiency: 95 },
  { provider: "HuggingFace", latencyP50: 110, latencyP95: 280, latencyP99: 450, qualityScore: 75, throughput: 200, costEfficiency: 88 }
];

// ============================================================================
// STYLES
// ============================================================================

const glassCard: React.CSSProperties = {
  background: "rgba(22, 28, 45, 0.6)",
  backdropFilter: "blur(12px)",
  border: "1px solid var(--glass-border)",
  borderRadius: "12px",
  padding: "24px"
};

const summaryCardStyle: React.CSSProperties = {
  ...glassCard,
  padding: "20px",
  display: "flex",
  flexDirection: "column",
  gap: "8px"
};

const tableHeaderCell: React.CSSProperties = {
  padding: "12px 16px",
  textAlign: "left" as const,
  fontSize: "13px",
  fontWeight: 600,
  color: "var(--text-secondary)"
};

const tableCell: React.CSSProperties = {
  padding: "14px 16px",
  fontSize: "13px",
  color: "var(--text-primary)"
};

const buttonPrimary: React.CSSProperties = {
  padding: "8px 16px",
  borderRadius: "8px",
  border: "none",
  background: "var(--accent-cyan)",
  color: "#fff",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
  transition: "opacity 0.15s"
};

const buttonSecondary: React.CSSProperties = {
  padding: "8px 16px",
  borderRadius: "8px",
  border: "1px solid var(--glass-border)",
  background: "transparent",
  color: "var(--text-secondary)",
  fontSize: "13px",
  fontWeight: 500,
  cursor: "pointer",
  transition: "background 0.15s"
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  padding: "10px 14px",
  borderRadius: "8px",
  border: "1px solid var(--glass-border)",
  background: "rgba(15, 23, 42, 0.5)",
  color: "var(--text-primary)",
  fontSize: "13px",
  outline: "none"
};

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

const getStatusColor = (status: ProviderStatus): string => {
  const colors = { ACTIVE: "var(--accent-emerald)", DEGRADED: "var(--accent-orange)", INACTIVE: "var(--text-muted)" };
  return colors[status];
};

// ============================================================================
// COMPONENT
// ============================================================================

export function EmbeddingProvidersPage() {
  const [providers] = useState<EmbeddingProvider[]>(mockProviders);
  const [routingPolicies] = useState<RoutingPolicy[]>(mockRoutingPolicies);
  const [benchmarks] = useState<BenchmarkResult[]>(mockBenchmarks);
  const [showAddForm, setShowAddForm] = useState(false);
  const [connectivityResults, setConnectivityResults] = useState<Record<string, ConnectivityCheck>>({});
  const [testingProvider, setTestingProvider] = useState<string | null>(null);

  // Add Provider form state
  const [newProvider, setNewProvider] = useState({
    type: "OPENAI",
    endpoint: "",
    apiKey: "",
    modelName: "",
    dimensions: "1536"
  });

  const totalEmbeddings = providers.reduce((sum, p) => sum + p.requestsPerDay, 0);
  const avgLatency = providers.filter(p => p.status !== "INACTIVE").reduce((sum, p) => sum + p.avgLatencyMs, 0) /
    providers.filter(p => p.status !== "INACTIVE").length;
  const monthlyCost = providers.reduce((sum, p) => sum + (p.requestsPerDay * 30 * p.costPer1KTokens * 0.5), 0);
  const activeProviders = providers.filter(p => p.status === "ACTIVE").length;

  const handleTestConnectivity = (providerId: string) => {
    setTestingProvider(providerId);
    setTimeout(() => {
      const provider = providers.find(p => p.id === providerId);
      const success = provider?.status !== "INACTIVE";
      setConnectivityResults(prev => ({
        ...prev,
        [providerId]: {
          providerId,
          status: success ? "SUCCESS" : "TIMEOUT",
          latencyMs: success ? Math.floor(Math.random() * 80) + 20 : 5000,
          message: success ? "Connection established successfully" : "Connection timed out after 5000ms",
          timestamp: new Date().toISOString()
        }
      }));
      setTestingProvider(null);
    }, 1500);
  };

  return (
    <div style={{ padding: "32px", maxWidth: "1400px", margin: "0 auto" }}>
      {/* Header */}
      <div style={{ marginBottom: "32px" }}>
        <h1 style={{ fontSize: "28px", fontWeight: 700, color: "var(--text-primary)", marginBottom: "8px" }}>
          Embedding Providers
        </h1>
        <p style={{ fontSize: "14px", color: "var(--text-secondary)" }}>
          Manage embedding provider configurations, routing policies, and performance benchmarks
        </p>
      </div>

      {/* Summary Cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "16px", marginBottom: "32px" }}>
        <div style={summaryCardStyle}>
          <span style={{ fontSize: "12px", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Active Providers</span>
          <span style={{ fontSize: "28px", fontWeight: 700, color: "var(--accent-cyan)" }}>{activeProviders}</span>
          <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>of {providers.length} total</span>
        </div>
        <div style={summaryCardStyle}>
          <span style={{ fontSize: "12px", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Total Embeddings / Day</span>
          <span style={{ fontSize: "28px", fontWeight: 700, color: "var(--accent-indigo)" }}>{totalEmbeddings.toLocaleString()}</span>
          <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>across all providers</span>
        </div>
        <div style={summaryCardStyle}>
          <span style={{ fontSize: "12px", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Avg Latency</span>
          <span style={{ fontSize: "28px", fontWeight: 700, color: "var(--accent-emerald)" }}>{avgLatency.toFixed(0)} ms</span>
          <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>active providers</span>
        </div>
        <div style={summaryCardStyle}>
          <span style={{ fontSize: "12px", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Monthly Cost (est.)</span>
          <span style={{ fontSize: "28px", fontWeight: 700, color: "var(--accent-orange)" }}>${monthlyCost.toFixed(2)}</span>
          <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>projected spend</span>
        </div>
      </div>

      {/* Provider Cards */}
      <div style={{ ...glassCard, marginBottom: "24px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "20px" }}>
          <h2 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)" }}>Provider Registry</h2>
          <button style={buttonPrimary} onClick={() => setShowAddForm(!showAddForm)}>
            {showAddForm ? "Cancel" : "+ Add Provider"}
          </button>
        </div>

        {/* Add Provider Form */}
        {showAddForm && (
          <div style={{ ...glassCard, background: "rgba(15, 23, 42, 0.4)", marginBottom: "20px" }}>
            <h3 style={{ fontSize: "15px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "16px" }}>New Provider Configuration</h3>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px" }}>
              <div>
                <label style={{ display: "block", fontSize: "12px", color: "var(--text-secondary)", marginBottom: "6px" }}>Provider Type</label>
                <select
                  style={inputStyle}
                  value={newProvider.type}
                  onChange={(e) => setNewProvider({ ...newProvider, type: e.target.value })}
                >
                  <option value="OPENAI">OpenAI</option>
                  <option value="COHERE">Cohere</option>
                  <option value="VLLM">vLLM (Self-hosted)</option>
                  <option value="HUGGINGFACE">HuggingFace</option>
                  <option value="CUSTOM">Custom</option>
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: "12px", color: "var(--text-secondary)", marginBottom: "6px" }}>API Endpoint</label>
                <input
                  style={inputStyle}
                  placeholder="https://api.example.com/v1/embed"
                  value={newProvider.endpoint}
                  onChange={(e) => setNewProvider({ ...newProvider, endpoint: e.target.value })}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "12px", color: "var(--text-secondary)", marginBottom: "6px" }}>API Key</label>
                <input
                  style={inputStyle}
                  type="password"
                  placeholder="sk-..."
                  value={newProvider.apiKey}
                  onChange={(e) => setNewProvider({ ...newProvider, apiKey: e.target.value })}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "12px", color: "var(--text-secondary)", marginBottom: "6px" }}>Model Name</label>
                <input
                  style={inputStyle}
                  placeholder="text-embedding-ada-002"
                  value={newProvider.modelName}
                  onChange={(e) => setNewProvider({ ...newProvider, modelName: e.target.value })}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "12px", color: "var(--text-secondary)", marginBottom: "6px" }}>Dimensions</label>
                <input
                  style={inputStyle}
                  type="number"
                  placeholder="1536"
                  value={newProvider.dimensions}
                  onChange={(e) => setNewProvider({ ...newProvider, dimensions: e.target.value })}
                />
              </div>
            </div>
            <div style={{ marginTop: "16px", display: "flex", gap: "12px" }}>
              <button style={buttonPrimary} onClick={() => setShowAddForm(false)}>Save Provider</button>
              <button style={buttonSecondary} onClick={() => setShowAddForm(false)}>Cancel</button>
            </div>
          </div>
        )}

        {/* Provider Cards Grid */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: "16px" }}>
          {providers.map((provider) => {
            const statusColor = getStatusColor(provider.status);
            const checkResult = connectivityResults[provider.id];
            return (
              <div
                key={provider.id}
                style={{
                  background: "rgba(15, 23, 42, 0.4)",
                  border: "1px solid var(--glass-border)",
                  borderRadius: "10px",
                  padding: "20px"
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "12px" }}>
                  <div>
                    <h3 style={{ fontSize: "15px", fontWeight: 600, color: "var(--text-primary)" }}>{provider.name}</h3>
                    <p style={{ fontSize: "12px", color: "var(--text-muted)", fontFamily: "var(--font-family-mono)" }}>{provider.model}</p>
                  </div>
                  <span
                    style={{
                      display: "inline-block",
                      padding: "4px 10px",
                      borderRadius: "6px",
                      fontSize: "11px",
                      fontWeight: 600,
                      backgroundColor: `${statusColor}20`,
                      color: statusColor,
                      border: `1px solid ${statusColor}40`
                    }}
                  >
                    {provider.status}
                  </span>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "14px" }}>
                  <div>
                    <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>Requests/Day</span>
                    <div style={{ fontSize: "16px", fontWeight: 600, color: "var(--text-primary)" }}>{provider.requestsPerDay.toLocaleString()}</div>
                  </div>
                  <div>
                    <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>Avg Latency</span>
                    <div style={{ fontSize: "16px", fontWeight: 600, color: "var(--text-primary)" }}>{provider.avgLatencyMs} ms</div>
                  </div>
                  <div>
                    <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>Cost/1K tokens</span>
                    <div style={{ fontSize: "16px", fontWeight: 600, color: "var(--text-primary)" }}>${provider.costPer1KTokens}</div>
                  </div>
                  <div>
                    <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>Dimensions</span>
                    <div style={{ fontSize: "16px", fontWeight: 600, color: "var(--text-primary)" }}>{provider.dimensions}</div>
                  </div>
                </div>

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: "12px", borderTop: "1px solid var(--glass-border)" }}>
                  <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                    Uptime: {provider.uptime}%
                  </span>
                  <button
                    style={{ ...buttonSecondary, padding: "6px 12px", fontSize: "11px" }}
                    onClick={() => handleTestConnectivity(provider.id)}
                    disabled={testingProvider === provider.id}
                  >
                    {testingProvider === provider.id ? "Testing..." : "Test Connection"}
                  </button>
                </div>

                {checkResult && (
                  <div
                    style={{
                      marginTop: "10px",
                      padding: "8px 12px",
                      borderRadius: "6px",
                      fontSize: "11px",
                      background: checkResult.status === "SUCCESS" ? "rgba(16, 185, 129, 0.1)" : "rgba(244, 63, 94, 0.1)",
                      color: checkResult.status === "SUCCESS" ? "var(--accent-emerald)" : "var(--accent-rose)",
                      border: `1px solid ${checkResult.status === "SUCCESS" ? "var(--accent-emerald)" : "var(--accent-rose)"}30`
                    }}
                  >
                    {checkResult.status === "SUCCESS" ? "✓" : "✗"} {checkResult.message} ({checkResult.latencyMs}ms)
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Routing Policies */}
      <div style={{ ...glassCard, marginBottom: "24px" }}>
        <h2 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "20px" }}>Routing Policies</h2>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid var(--glass-border)" }}>
                <th style={tableHeaderCell}>Tenant</th>
                <th style={tableHeaderCell}>Use Case</th>
                <th style={tableHeaderCell}>Primary Provider</th>
                <th style={tableHeaderCell}>Fallback Provider</th>
                <th style={tableHeaderCell}>Status</th>
              </tr>
            </thead>
            <tbody>
              {routingPolicies.map((policy) => (
                <tr key={policy.id} style={{ borderBottom: "1px solid var(--glass-border)" }}>
                  <td style={tableCell}>{policy.tenant}</td>
                  <td style={tableCell}>{policy.useCase}</td>
                  <td style={{ ...tableCell, color: "var(--accent-cyan)" }}>{policy.primaryProvider}</td>
                  <td style={{ ...tableCell, color: "var(--text-secondary)" }}>{policy.fallbackProvider}</td>
                  <td style={tableCell}>
                    <span
                      style={{
                        display: "inline-block",
                        padding: "3px 10px",
                        borderRadius: "6px",
                        fontSize: "11px",
                        fontWeight: 600,
                        backgroundColor: policy.enabled ? "rgba(16, 185, 129, 0.15)" : "rgba(107, 114, 128, 0.15)",
                        color: policy.enabled ? "var(--accent-emerald)" : "var(--text-muted)"
                      }}
                    >
                      {policy.enabled ? "ENABLED" : "DISABLED"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Benchmark Results */}
      <div style={glassCard}>
        <h2 style={{ fontSize: "18px", fontWeight: 600, color: "var(--text-primary)", marginBottom: "20px" }}>Benchmark Results</h2>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ borderBottom: "1px solid var(--glass-border)" }}>
                <th style={tableHeaderCell}>Provider</th>
                <th style={tableHeaderCell}>P50 Latency</th>
                <th style={tableHeaderCell}>P95 Latency</th>
                <th style={tableHeaderCell}>P99 Latency</th>
                <th style={tableHeaderCell}>Quality Score</th>
                <th style={tableHeaderCell}>Throughput (req/s)</th>
                <th style={tableHeaderCell}>Cost Efficiency</th>
              </tr>
            </thead>
            <tbody>
              {benchmarks.map((bm) => (
                <tr key={bm.provider} style={{ borderBottom: "1px solid var(--glass-border)" }}>
                  <td style={{ ...tableCell, fontWeight: 600 }}>{bm.provider}</td>
                  <td style={tableCell}>{bm.latencyP50} ms</td>
                  <td style={tableCell}>{bm.latencyP95} ms</td>
                  <td style={tableCell}>{bm.latencyP99} ms</td>
                  <td style={tableCell}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <div style={{ width: "60px", height: "6px", borderRadius: "3px", background: "rgba(255,255,255,0.1)" }}>
                        <div style={{ width: `${bm.qualityScore}%`, height: "100%", borderRadius: "3px", background: bm.qualityScore >= 90 ? "var(--accent-emerald)" : bm.qualityScore >= 80 ? "var(--accent-cyan)" : "var(--accent-orange)" }} />
                      </div>
                      <span>{bm.qualityScore}%</span>
                    </div>
                  </td>
                  <td style={tableCell}>{bm.throughput}</td>
                  <td style={tableCell}>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <div style={{ width: "60px", height: "6px", borderRadius: "3px", background: "rgba(255,255,255,0.1)" }}>
                        <div style={{ width: `${bm.costEfficiency}%`, height: "100%", borderRadius: "3px", background: "var(--accent-indigo)" }} />
                      </div>
                      <span>{bm.costEfficiency}%</span>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

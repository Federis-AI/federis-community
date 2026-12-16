import { AlertTriangle, Check, Clock, Folder, X } from "lucide-react";
import type { ReactNode } from "react";

import type { ConnectorSummary, DocumentIndexSummary } from "../../lib/ingestion-summary.js";
import { ThroughputSparkline } from "./ThroughputSparkline.js";

// The three cards at the top of the Knowledge Base: the live pipeline, the
// document directories and the data connectors, each with a figure, a caption
// and a row of counts.

type Tone = "success" | "info" | "warning" | "danger";
type Metric = { icon: ReactNode; tone: Tone; value: number; label: string };

function FigureCard({ figure, caption, metrics, loading }: { figure: number; caption: string; metrics: Metric[]; loading: boolean }) {
  return (
    <section className="gov-figure" aria-label={caption}>
      <div className="gov-figure__main">
        <div className="gov-figure__value">{loading ? "—" : figure}</div>
        <div className="gov-figure__caption">{caption}</div>
      </div>
      <div className="gov-figure__metrics">
        {metrics.map((metric) => (
          <div key={metric.label} className="gov-figure__metric">
            <span className="gov-figure__icon" data-tone={metric.tone}>
              {metric.icon}
            </span>
            <span>
              <span className="gov-figure__metric-value">{loading ? "—" : metric.value}</span>
              <span className="gov-figure__metric-label">{metric.label}</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function IngestionOverview({
  loading,
  running,
  failedJobs,
  directories,
  documents,
  connectors,
  connectorCounts
}: {
  loading: boolean;
  running: number;
  failedJobs: number;
  directories: number;
  documents: DocumentIndexSummary;
  connectors: number;
  connectorCounts: ConnectorSummary;
}) {
  return (
    <div className="gov-overview">
      <section className="gov-figure" aria-label="Active ingestion pipeline">
        <div className="gov-figure__main">
          <div className="gov-figure__value">{loading ? "—" : running}</div>
          <div className="gov-figure__caption">
            {running === 1 ? "Ingestion Job Running" : "Ingestion Jobs Running"}
            {failedJobs > 0 && <span className="gov-figure__flag">{failedJobs} failed</span>}
          </div>
        </div>
        <ThroughputSparkline />
      </section>
      <FigureCard
        loading={loading}
        figure={directories}
        caption={directories === 1 ? "Document Directory" : "Document Directories"}
        metrics={[
          { icon: <Folder size={16} />, tone: "success", value: documents.indexed, label: "Indexed" },
          { icon: <Clock size={16} />, tone: "info", value: documents.processing, label: "Processing" },
          { icon: <AlertTriangle size={16} />, tone: "warning", value: documents.failed, label: "Failed" }
        ]}
      />
      <FigureCard
        loading={loading}
        figure={connectors}
        caption={connectors === 1 ? "Data Connector" : "Data Connectors"}
        metrics={[
          { icon: <Check size={16} />, tone: "success", value: connectorCounts.connected, label: "Connected" },
          { icon: <Clock size={16} />, tone: "info", value: connectorCounts.pending, label: "Pending" },
          { icon: <X size={16} />, tone: "danger", value: connectorCounts.failed, label: "Failed" }
        ]}
      />
    </div>
  );
}

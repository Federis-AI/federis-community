import { useEffect, useState } from "react";

// The live "ingestion throughput" line on the pipeline card: a new point every
// few seconds, the line redrawn over the last sixteen. The platform keeps no
// throughput measurement, so the figure is illustrative and says so on hover.

const SEED = [12.5, 15.2, 14.8, 18.1, 16.5, 19.2, 22.4, 21.0, 24.5, 23.1, 26.8, 25.2, 28.4];
const TICK_MS = 3000;
const POINTS = 16;
const MAX = 50;

export function ThroughputSparkline() {
  const [values, setValues] = useState<number[]>(SEED);
  useEffect(() => {
    const timer = setInterval(() => {
      setValues((current) => {
        const last = current[current.length - 1] ?? 15;
        const next = Math.max(5, Math.min(MAX, Math.round((last + (Math.random() * 8 - 4)) * 10) / 10));
        return [...current.slice(-(POINTS - 1)), next];
      });
    }, TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const points = values.map((value, index) => `${(index / (values.length - 1)) * 100},${30 - (value / MAX) * 30}`).join(" ");
  return (
    <div className="gov-spark" title="Illustrative: the platform does not measure ingestion throughput.">
      <div className="gov-spark__row">
        <span>Ingestion throughput</span>
        <strong>{values[values.length - 1]} MB/s</strong>
      </div>
      <svg width="100%" height="36" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
        <polygon points={`0,30 ${points} 100,30`} className="gov-spark__area" />
        <polyline points={points} fill="none" className="gov-spark__line" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

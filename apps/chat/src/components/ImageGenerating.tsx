import { useEffect, useRef } from "react";

// The placeholder shown while an image renders: a field of dots lit by a
// few slowly drifting glows, in the shape the image will have (the plan's
// aspect ratio), sized like the finished image so nothing jumps when it
// arrives. No percentage: the model reports no progress, and a made-up
// number would be worse than none.

const DOT_SPACING = 13;
// Three soft glows drifting across the field (a full sweep in roughly
// 10-20 s), and every dot twinkling on its own phase, so the field reads as
// alive at a glance.
const GLOWS = [
  { speedX: 0.00042, speedY: 0.00061, phase: 0, radius: 0.42 },
  { speedX: 0.00067, speedY: 0.00037, phase: 2.1, radius: 0.34 },
  { speedX: 0.00029, speedY: 0.00079, phase: 4.2, radius: 0.38 }
];
const TWINKLE_SPEED = 0.0032;

// A stable pseudo-random phase per dot.
const dotPhase = (column: number, row: number): number => {
  const seed = Math.sin(column * 127.1 + row * 311.7) * 43758.5453;
  return (seed - Math.floor(seed)) * Math.PI * 2;
};

// `glowTime` moves the glows; `twinkleTime` only fades dots in and out —
// under reduced motion the glows hold still and the dots fade slowly.
const drawFrame = (context: CanvasRenderingContext2D, width: number, height: number, glowTime: number, twinkleTime: number) => {
  context.clearRect(0, 0, width, height);
  const glows = GLOWS.map((glow) => ({
    x: width * (0.5 + 0.36 * Math.sin(glowTime * glow.speedX + glow.phase)),
    y: height * (0.5 + 0.36 * Math.cos(glowTime * glow.speedY + glow.phase * 1.3)),
    r: Math.max(width, height) * glow.radius
  }));
  const offsetX = (width % DOT_SPACING) / 2 + DOT_SPACING / 2;
  const offsetY = (height % DOT_SPACING) / 2 + DOT_SPACING / 2;
  let row = 0;
  for (let y = offsetY; y < height; y += DOT_SPACING, row += 1) {
    let column = 0;
    for (let x = offsetX; x < width; x += DOT_SPACING, column += 1) {
      let glow = 0;
      for (const light of glows) {
        const dx = (x - light.x) / light.r;
        const dy = (y - light.y) / light.r;
        glow += Math.exp(-(dx * dx + dy * dy) * 1.8);
      }
      const twinkle = 0.5 + 0.5 * Math.sin(twinkleTime * TWINKLE_SPEED + dotPhase(column, row));
      const intensity = Math.min(1, glow) * (0.7 + 0.3 * twinkle);
      const size = 0.7 + intensity * 1.9 + twinkle * 0.25;
      // The theme's mint (--mint, #16b899): faint at rest, full where a glow passes.
      context.fillStyle = `rgba(22, 184, 153, ${0.12 + 0.08 * twinkle + intensity * 0.8})`;
      context.beginPath();
      context.arc(x, y, size, 0, Math.PI * 2);
      context.fill();
    }
  }
};

export const ImageGenerating = ({ aspectRatio, editing }: { aspectRatio: string; editing: boolean }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [ratioW, ratioH] = aspectRatio.split(":").map(Number) as [number, number];
  const ratio = ratioW / ratioH;

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let frame = 0;
    let size = { width: 0, height: 0 };
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const scale = globalThis.devicePixelRatio || 1;
      size = { width: rect.width, height: rect.height };
      canvas.width = Math.round(rect.width * scale);
      canvas.height = Math.round(rect.height * scale);
      context.setTransform(scale, 0, 0, scale, 0, 0);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    const loop = (time: number) => {
      drawFrame(context, size.width, size.height, reducedMotion ? 0 : time, reducedMotion ? time * 0.35 : time);
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  const label = editing ? "Editing image" : "Creating image";
  return (
    <div
      className="image-generating"
      style={{ aspectRatio: `${ratioW} / ${ratioH}`, ["--image-ratio" as string]: String(ratio) }}
      role="status"
      aria-live="polite"
      aria-label={label}
    >
      <canvas ref={canvasRef} aria-hidden="true" />
      <span className="image-generating-label">{label}</span>
    </div>
  );
};

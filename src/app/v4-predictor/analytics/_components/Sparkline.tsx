"use client";

/**
 * A 5-match form sparkline as inline SVG.
 *
 * Hand-drawn rather than pulled from a chart library: this app ships to Termux
 * and a chart dependency costs more bundle than the whole slate. Five points
 * need five `<rect>`s, not a rendering engine.
 *
 * Bar height encodes venue-adjusted result quality (win 1.0, draw 0.55, loss
 * 0.15) and colour repeats it, so the shape survives greyscale printing.
 */

const QUALITY: Record<string, number> = { W: 1, D: 0.55, L: 0.15 };
const FILL: Record<string, string> = {
  W: "fill-emerald-400",
  D: "fill-slate-500",
  L: "fill-red-500/80",
};

export function Sparkline({
  form,
  label,
}: {
  /** Most recent last. */
  form: string;
  label: string;
}) {
  const results = form.split("").filter((c) => c in QUALITY);
  if (results.length === 0) {
    return <span className="text-[10px] text-slate-600">no form</span>;
  }
  const width = 6;
  const gap = 2;
  const height = 18;

  return (
    <svg
      role="img"
      aria-label={`${label} recent form: ${results.join(" ")}`}
      width={results.length * (width + gap) - gap}
      height={height}
      className="shrink-0"
    >
      {results.map((result, i) => {
        const h = Math.max(3, QUALITY[result] * height);
        return (
          <rect
            key={i}
            x={i * (width + gap)}
            y={height - h}
            width={width}
            height={h}
            rx={1}
            className={FILL[result]}
          />
        );
      })}
    </svg>
  );
}

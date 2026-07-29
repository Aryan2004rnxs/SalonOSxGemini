/**
 * The garland — a strand of marigold and leaf beads, as hung over a shop doorway.
 *
 * This is the design's single ornament. Everything else in the portal is quiet, which
 * is what lets this land. Purely decorative, so it is hidden from assistive tech.
 */
export default function Garland({ beads = 9 }: { beads?: number }) {
  return (
    <div className="garland" aria-hidden="true">
      {Array.from({ length: beads }, (_, i) => (
        <span
          key={i}
          className="garland__bead"
          // Staggered so the strand appears to be strung left to right on load.
          style={{ animationDelay: `${i * 45}ms` }}
        />
      ))}
    </div>
  );
}

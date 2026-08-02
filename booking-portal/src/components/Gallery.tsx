import type { Photo } from '@/lib/media';

/**
 * The salon's own photographs, as a filmstrip that bleeds off the right edge.
 *
 * Why a strip and not a grid: a customer is deciding whether they like the work, and
 * that is a browsing action, not a scanning one. A strip invites a swipe and costs one
 * screen of vertical space; a grid of six costs three and stops the page dead before the
 * menu.
 *
 * The first photograph is wider than the rest. That is the owner's chosen first
 * impression getting the space it earns, and it also makes the strip's edge visibly
 * irregular, so it reads as photographs rather than as a component.
 *
 * A salon with exactly one photograph gets a single wide plate instead, because one card
 * in a filmstrip is not a filmstrip — it is a strip with a hole in it. The cover also
 * appears here even though the crown is using it as a ground: up there it is dimmed to
 * near-ink on purpose, so this is the only place it can actually be looked at.
 *
 * Renders nothing at all when there are no photographs — no placeholder, no "add photos"
 * prompt. A customer-facing page must never show a salon's unfinished setup.
 */
export default function Gallery({ photos }: { photos: Photo[] }) {
  if (photos.length === 0) return null;

  return (
    <section
      className={`gallery${photos.length === 1 ? ' gallery--one' : ''}`}
      aria-label="Photos of the salon"
    >
      <div className="gallery__strip">
        {photos.map((photo, i) => (
          <figure className="gallery__item" key={photo.url}>
            {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary Supabase Storage / Google URL, no remote-pattern config */}
            <img
              src={photo.url}
              alt=""
              /* The first two are above or near the fold; the rest wait until swiped to. */
              loading={i < 2 ? 'eager' : 'lazy'}
              decoding="async"
            />
            {/* Google's Maps Platform terms require the attribution to travel with the
                photo. media.ts drops any Google photo whose attribution is missing, so
                if this renders, the credit exists. */}
            {photo.attribution && (
              <figcaption className="gallery__credit">{photo.attribution}</figcaption>
            )}
          </figure>
        ))}
      </div>
    </section>
  );
}

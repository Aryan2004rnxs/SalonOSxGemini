import Link from 'next/link';

import type { SalonRow } from '@/lib/types';

/**
 * Shown when an ORG slug covers several branches. Each row leads to that branch's own
 * slug, so the customer's next link is shareable and bookmarkable.
 *
 * Locality is the primary label rather than branch name, because "Kothrud" tells a
 * customer where to go and "Branch 2" does not.
 */
export default function BranchPicker({ branches }: { branches: SalonRow[] }) {
  return (
    <section className="sheet">
      <div className="block">
        <div className="block__head">
          <h2 className="block__title">Which location?</h2>
          <span className="block__hint">{branches.length} to choose from</span>
        </div>

        <div className="branches">
          {branches.map((b) => {
            const where = [b.city, b.pincode].filter(Boolean).join(' · ');
            return (
              <Link className="branch" href={`/${b.slug}`} key={b.branch_id}>
                <span className="branch__body">
                  <span className="branch__name">{b.display_name || b.branch_name}</span>
                  <span className="branch__where">
                    {where || b.branch_name}
                    {b.google_rating != null ? ` · ★ ${b.google_rating.toFixed(1)}` : ''}
                  </span>
                </span>
                <span className="branch__go" aria-hidden="true">
                  →
                </span>
              </Link>
            );
          })}
        </div>
      </div>
    </section>
  );
}

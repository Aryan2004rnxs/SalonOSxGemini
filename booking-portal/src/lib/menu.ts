import type { ServiceCategory, ServiceRow } from './types';

/**
 * The service menu's grouping.
 *
 * Lives in its own module rather than inside BookingFlow because the preview route is a
 * Server Component that renders the same menu read-only, and an owner checking their page
 * before publishing must see exactly the grouping a customer will see. Two copies of this
 * logic would drift, and the first symptom would be an owner filing a service under
 * "Colour" and not finding it there on the live page.
 *
 * Nothing here touches price, duration, or availability. Category is a label.
 */

export type MenuGroup = {
  key: string;
  label: string;
  services: ServiceRow[];
};

/**
 * Menu order. Matches get_public_services()'s ORDER BY so the client never re-sorts what
 * the database already sorted — and so a category added in SQL without a label here still
 * renders (it falls through to the uncategorised group rather than vanishing).
 */
export const CATEGORY_LABEL: Record<ServiceCategory, string> = {
  HAIR: 'Hair',
  COLOUR: 'Colour',
  SKIN: 'Skin & beauty',
  NAILS: 'Nails',
  GROOMING: 'Grooming',
};

export const CATEGORY_ORDER: ServiceCategory[] = [
  'HAIR',
  'COLOUR',
  'SKIN',
  'NAILS',
  'GROOMING',
];

/**
 * Group the menu by category, preserving the order get_public_services() returned.
 *
 * Services the owner has not filed yet go last under "More services" — never hidden. A
 * salon that has just signed up has no categories at all, and in that case there is one
 * group and the caller drops the heading entirely.
 */
export function groupByCategory(services: ServiceRow[]): MenuGroup[] {
  const buckets = new Map<string, ServiceRow[]>();
  for (const s of services) {
    const key = s.category ?? 'OTHER';
    const bucket = buckets.get(key);
    if (bucket) bucket.push(s);
    else buckets.set(key, [s]);
  }

  const groups: MenuGroup[] = [];
  for (const key of CATEGORY_ORDER) {
    const list = buckets.get(key);
    if (list?.length) groups.push({ key, label: CATEGORY_LABEL[key], services: list });
  }

  const rest = buckets.get('OTHER');
  if (rest?.length) {
    groups.push({
      key: 'OTHER',
      // "More services" only makes sense alongside named groups. When it is the only
      // group there is no heading rendered anyway, so the label never shows on its own.
      label: 'More services',
      services: rest,
    });
  }
  return groups;
}

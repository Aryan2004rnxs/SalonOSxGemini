import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

import { getReceipt, inr, paymentLabel } from '@/lib/receipt';

/**
 * booking.hivance.app/r/{token} — the customer's bill.
 *
 * ============================================================================
 * WHY BILLS LIVE HERE AND NOT ON bill.hivance.app
 * ============================================================================
 * A separate host would need a fourth deploy pipeline, a second copy of the Supabase service
 * key, and either a duplicated design system or one that drifts from Mirror & Brass.
 *
 * The decisive argument is the OTP history page: a customer who verifies by SMS to see past
 * bookings must see their BILLS in the same session. On a different origin that means either
 * authenticating twice or scoping the session cookie to `.hivance.app` — broadening a customer
 * session across the whole domain to avoid one route is the wrong trade.
 *
 * booking.hivance.app is no longer "the booking portal"; it is the customer portal. If the
 * vanity URL is ever wanted, bill.hivance.app can be added as a Vercel domain alias pointing at
 * this same project — cosmetics, not architecture.
 *
 * ============================================================================
 * WHY THE BODY OF THE WHATSAPP STILL CARRIES THE TOTAL
 * ============================================================================
 * This page holds the itemisation, the split-payment breakdown and the saving. The MESSAGE holds
 * the summary, because a customer who never taps the button must still learn what they paid.
 * The page is depth, not the only copy.
 *
 * Never indexed: a bill in a search result is somebody's spending in a search result.
 */

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Your bill — Hivance',
  robots: { index: false, follow: false },
};

type Props = {
  params: Promise<{ token: string }>;
};

export default async function ReceiptPage({ params }: Props) {
  const { token } = await params;

  // Shape-check before touching the database: 10 chars of Crockford base32 (no I/L/O/U), so a
  // scanner probing /r/foo never reaches the RPC.
  if (!/^[0-9A-HJKMNP-TV-Z]{10}$/.test(token)) notFound();

  const receipt = await getReceipt(token);
  if (!receipt) notFound();

  const saved = receipt.discount_amount;
  const isVoid = receipt.status === 'CANCELLED';
  const isRefunded = receipt.status === 'REFUNDED';

  return (
    <div className="shell" style={{ paddingBottom: 'var(--sp-8)' }}>
      <main>
        <div className="wrap">
          <header className="manage__head">
            <p className="eyebrow">{receipt.salon_name}</p>
            <h1 className="manage__title">
              {isVoid ? 'This bill was cancelled' : isRefunded ? 'This bill was refunded' : 'Your bill'}
            </h1>
            <p className="manage__lede">
              {isVoid
                ? 'It is no longer payable. If you have already paid it, contact the salon about the refund.'
                : isRefunded
                  ? 'A refund has been issued against this bill. Bank refunds usually take 3–5 working days.'
                  : `Paid on ${formatDate(receipt.created_at)}${
                      receipt.customer_name ? ` · ${receipt.customer_name}` : ''
                    }`}
            </p>
          </header>

          {/* The same ticket object as the booking confirmation — one visual language for
              "here is your record of a thing that happened". */}
          <div className="ticket">
            <div className="ticket__ref">
              <span className="ticket__ref-label">Bill reference</span>
              {/* public_token doubles as the human-readable reference, because invoices.id is a
                  client-generated UUID and unquotable over a phone. */}
              <span className="ticket__ref-code">{receipt.public_token}</span>
            </div>

            <div className="ticket__body">
              {receipt.line_items.map((li, i) => (
                <div className="ticket__row" key={`${li.item_name}-${i}`}>
                  <span className="ticket__key">
                    {li.item_name}
                    {li.quantity > 1 ? ` × ${li.quantity}` : ''}
                    {li.staff_name ? ` · ${li.staff_name}` : ''}
                  </span>
                  <span className="ticket__val">₹{inr(li.unit_price * li.quantity)}</span>
                </div>
              ))}

              {receipt.line_items.length === 0 && (
                <div className="ticket__row">
                  <span className="ticket__key">Salon service</span>
                  <span className="ticket__val">₹{inr(receipt.subtotal_amount)}</span>
                </div>
              )}

              {/* Subtotal only earns a line when something changes it — otherwise it just
                  repeats the total directly above it. */}
              {(saved > 0 || receipt.tax_amount > 0) && (
                <div className="ticket__row">
                  <span className="ticket__key">Subtotal</span>
                  <span className="ticket__val">₹{inr(receipt.subtotal_amount)}</span>
                </div>
              )}

              {saved > 0 && (
                <div className="ticket__row">
                  <span className="ticket__key">
                    {receipt.offer_title ? receipt.offer_title : 'Discount'}
                  </span>
                  <span className="ticket__val ticket__val--offer">−₹{inr(saved)}</span>
                </div>
              )}

              {receipt.tax_amount > 0 && (
                <div className="ticket__row">
                  <span className="ticket__key">Tax</span>
                  <span className="ticket__val">₹{inr(receipt.tax_amount)}</span>
                </div>
              )}

              <div className="ticket__row">
                <span className="ticket__key">
                  {isVoid ? 'Cancelled amount' : isRefunded ? 'Refunded' : 'Paid'}
                  {!isVoid && !isRefunded && receipt.payments.length > 0
                    ? ` by ${paymentLabel(receipt.payments)}`
                    : ''}
                </span>
                <span className="ticket__val">₹{inr(receipt.total_amount)}</span>
              </div>
            </div>
          </div>

          {/* The saving, called out once. On an Indian salon bill this is the most satisfying
              line on the page, and burying it inside the column above wastes it. */}
          {saved > 0 && !isVoid && (
            <p className="policy" style={{ margin: '-0.75rem 0 1.5rem' }}>
              You saved ₹{inr(saved)} on this visit.
            </p>
          )}

          {/* A split payment is the one case where the single "Paid by Split" line above is not
              enough — the customer wants to see which part went where. */}
          {receipt.payments.length > 1 && (
            <section className="section">
              <div className="section__head">
                <h2 className="section__title">How it was paid</h2>
              </div>
              <ul className="plain-list">
                {receipt.payments.map((p, i) => (
                  <li className="line" key={`${p.method}-${i}`}>
                    <span className="line__body">
                      <span className="line__name">{paymentLabel([p])}</span>
                    </span>
                    <span className="line__price">₹{inr(p.amount)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="section">
            <div className="manage__actions">
              <a className="btn btn--primary btn--block" href={`/${receipt.slug}`}>
                Book again
              </a>

              {receipt.google_maps_url && (
                <a
                  className="btn btn--ghost btn--block"
                  href={receipt.google_maps_url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Get directions
                </a>
              )}

              {receipt.contact_phone && (
                <a className="btn btn--ghost btn--block" href={`tel:${receipt.contact_phone}`}>
                  Call the salon
                </a>
              )}
            </div>

            <p className="policy" style={{ marginTop: 'var(--sp-6)' }}>
              {receipt.contact_phone
                ? `Any question about this bill? Call ${receipt.contact_phone} and quote ${receipt.public_token}.`
                : `Any question about this bill? Quote ${receipt.public_token} when you contact the salon.`}
            </p>
          </section>
        </div>
      </main>
    </div>
  );
}

/** '3 August 2026' from a timestamptz. */
function formatDate(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  // Rendered in IST rather than the server's zone: this is an Indian salon's bill, and Vercel
  // runs UTC — an evening visit would otherwise print as the previous day.
  return dt.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

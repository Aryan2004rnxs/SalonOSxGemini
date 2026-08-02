# Mirror & Brass — the booking portal's design ideology

The rules this portal is built on, and the reasoning behind each one, so the next change
extends the design instead of diluting it.

## Who this page is for

A customer of a mid-to-luxury Indian salon, on a phone, who was sent a link over WhatsApp
or found it in an Instagram bio. They are deciding two things at once: *when can I come in*,
and *is this place as good as it looks*. The page has to answer both, and the second answer
is carried entirely by how the page itself is made. A salon charging ₹6,500 for balayage
cannot be represented by a booking form that looks free.

The single job of `/[slug]`: **turn a link into a confirmed appointment, and look worth the
price on the way.** Everything on the page either serves that or is cut.

## Tokens

```
--ink    #17130F   near-black, warm. Text, and the crown's ground.
--paper  #F7F5F2   the page. Warm, but not cream — see "what this is not".
--card   #FFFFFF   raised surfaces. The booking card is the only true white.
--brass  #B0813F   ALWAYS A LINE, NEVER A MASS.
--stone  #78716C   secondary text.
--line   #E3DED7   hairlines and borders.
```

**The brass rule is the load-bearing one.** Brass appears as the stub's 2px spine, the
eyebrow lettering, a hairline under an offered price, the focus ring, the offer note's left
edge. It is never a filled button, never a background, never a large area. Gold used as a
mass is the visual signature of cheap "premium" — a filled gold button reads as a discount
coupon. Gold used as a *line* reads as the edge of something well-made: a mirror's frame, a
brass fitting, the trim on a good business card. One material, two completely different
class signals, decided entirely by area.

## Type

| Role | Face | Why |
|---|---|---|
| Display | **Bricolage Grotesque** (variable, `opsz` axis) | Slightly irregular grotesque — confident without being a fashion-house serif. The optical-size axis is why it is a variable font here: the salon name sets up to 60px and section titles at 22px, and `opsz` keeps the large setting from looking like the small one scaled up. |
| Body & figures | **Inter Tight** | Prices and times are the most-read content on the page. Tabular figures mean ₹1,200 and ₹6,500 align in a column, and a slot list reads as a list rather than ragged text. |
| Guest voice | **Newsreader italic** | Used **exactly twice**: the tagline in the crown, and the "about" paragraph. It is the salon speaking in its own voice, so it is rationed — a third use would make it a decoration instead of a voice. |

## Layout

Full-bleed and wrapped regions alternate deliberately:

```
┌──────────────────────────────────┐
│ CROWN — full bleed, ink ground,  │  cover photo dimmed to near-ink
│ cover behind type                │  so the type stays legible
├───────┬──────────────────┬───────┤
│       │  BOOKING CARD    │       │  .wrap, max 35rem — the only
│       │  services/day/   │       │  true white on the page
│       │  time            │       │
├───────┴──────────────────┴───────┤
│ GALLERY — bleeds off the right ──┼──▶  first photo aligns with the
├───────┬──────────────────┬───────┤     card's content edge above it
│       │  VISIT DETAILS   │       │
│       │  hours, address  │       │
└───────┴──────────────────┴───────┘
  ▔▔▔▔▔ STUB BAR — fixed, brass spine ▔▔▔▔▔
```

The gallery's left padding is `max(var(--sp-4), calc((100% - 35rem) / 2 + var(--sp-4)))` so
the first photo lines up with the card's *content* edge at any viewport while the strip runs
off the right. A filmstrip that stops politely at a margin is a grid; one that runs off the
edge is a strip you scroll.

## Signature: the stub becomes the ticket

One object, two states, and the only element here that could not be lifted into another
design. As the customer chooses, a card assembles itself along the bottom of the screen —
brass spine first, then the services, then the day and time, then the amount, each line
arriving as it becomes true. On success **that same object** — same spine, same measure,
same tabular figures — resolves into the ticket carrying their reference code.

The thing they were building turns out to be the thing they receive. This is where the
boldness is spent; everything around it stays quiet.

## What this is not

The portal previously looked like AI-default design: cream `#F4F1EA`, a high-contrast serif
display, a terracotta accent. That palette is a *default*, not a choice, and it appears
regardless of subject. `--paper #F7F5F2` is warm but reads as paper stock rather than latte;
the display face is a grotesque rather than a serif; the accent is a metal line rather than
an earth tone.

Also rejected, deliberately:
- **`01 / 02 / 03` numbering.** The home page's three points are properties of a booking
  link, not steps in a sequence. They are a `<dl>`. Numbering content that has no order
  claims information the content does not carry.
- **Per-salon theming.** `brand_color` exists in the database and stays unused. One Hivance
  look for every salon, so quality does not depend on an owner's colour taste.
- **Ornament.** The old design's `Garland` component is deleted. Nothing on this page is
  decoration.

## Honesty rules (these are design rules, not just engineering ones)

The portal makes promises about money and availability, so the interface may only state what
the database will back:

1. **Offers are shown and held, never applied.** The portal displays the offer and records
   `intended_campaign_offer_id` on the appointment; staff apply the real discount at billing.
   No pricing math ever writes a reduced total.
2. **A ticket may only print a discount that is actually on the row.** `create_booking()`
   re-checks eligibility and silently stores NULL if an offer expired mid-flow, so the API
   reads the row back and returns `offerHeld`; the confirmation gates the discount line on
   it. Otherwise a customer arrives expecting money off that the counter has no record of.
3. **"Fully booked" and "we could not check" are different sentences.** A failed
   availability request renders *Couldn't load the times* with a retry — never "every place
   is taken", which would send someone elsewhere for a slot that was free.
4. **Personal offers resolve only from the signed `hv_phone` cookie**, never from a phone in
   the URL. A personal offer is evidence that a number belongs to a customer of this salon;
   resolving one for any typed number turns the page into an oracle for that fact.

## Quality floor — met, never announced

Verified by `scripts/check-a11y.mjs`, not by assertion:

- No horizontal scroll at 320px, and nothing overflows `.wrap` (the date strip and gallery
  are intentional scrollers and are excluded by detecting a scrollable ancestor).
- Every interactive element shows the brass focus ring **when reached by Tab**. Tested with
  real key presses: `:focus-visible` is a heuristic based on how focus arrived, so a
  scripted `.focus()` proves nothing.
- Reduced motion resolves to the **final** state. A `.rise` that animates from `opacity: 0`
  must end visible, not stay hidden.

## Tools

```
scripts/shoot.mjs         full-page shots at 320 / 390 / 1280
scripts/shoot-states.mjs  drives the flow — services chosen, offer note, stub bar filled
scripts/shoot-el.mjs      single elements at 3x, dev overlay hidden
scripts/check-a11y.mjs    the quality floor above; exits non-zero on failure
scripts/measure.mjs       stub bar height vs the padding .shell reserves for it
```

All four render `/design-harness`, which mounts the real components against fixture data and
**404s in production** — the fixtures name a salon that does not exist, and a fake shopfront
on the booking domain would be indistinguishable from a real one. Playwright is resolved via
`PW_PATH` rather than added to `package.json`; a review tool is not a dependency of the
product, and this lockfile is pinned deliberately.

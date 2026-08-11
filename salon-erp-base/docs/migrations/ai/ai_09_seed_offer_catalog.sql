-- ====================================================================================
-- MIGRATION ai_09 — SEED ai.offer_catalog: ALL 24 MECHANISM PRIMITIVES
-- ====================================================================================
-- Reference: docs/architecture/09-data-contracts.md §9 (the column set, the Phase 1
--            live-menu table naming all 24 codes and which are off and why),
--            docs/architecture/DECISIONS.md D-053/D-054 (catalog is global, holds
--            physics not policy, brand and tier are separate vetoes, never weights),
--            D-055 (the three wallet-dependent codes ship disabled),
--            D-015 (Stage 1 permits only zero-cash mechanisms -- arithmetic, not caution),
--            plans/offers.md (the source catalog: definition, purpose, COGS/margin risk,
--            brand risk, and the T1-T4 tier viability ratings mapped below).
--
-- THE 24 ROWS ARE THE COMPLETE MECHANISM SPACE, NOT THE LIVE MENU
-- ------------------------------------------------------------------------------------
-- Disabled rows are still INSERTed (doc 09 §9): "the catalog stays a complete
-- description of the mechanism space and the menu query needs no special cases." Every
-- disabled row carries a disabled_reason -- a future session must be able to tell
-- "deliberately off" from "forgotten", which is also enforced structurally by ai_02's
-- offer_catalog_disabled_reason_required CHECK.
--
-- Phase 1 live menu, exactly as doc 09 §9's table specifies:
--   Stage 1 (7, min_data_maturity = 1): ADDON_FREE BUNDLE_SUITE REBOOKING_INCENTIVE
--       SPEND_THRESHOLD VOLUME_PACKAGE UPGRADE_DIFFERENTIAL BOUNCEBACK_VOUCHER
--   Stage 2 (+3, min_data_maturity = 2): DISCOUNT_CASH DISCOUNT_PCT OFFPEAK_YIELD
--   Owner-triggered (1): FLASH_LASTMIN
--   Off, no data (10): SUBSCRIPTION REFERRAL_TWO_SIDED REFERRAL_ONE_SIDED RETAIL_GWP
--       MINI_SAMPLE GROUP_PARTY LOYALTY_POINTS PREPAID_PASS GIFT_CARD_BONUS MYSTERY_OFFER
--   Off, another workflow owns (3): BIRTHDAY_MILESTONE WINBACK_LAPSED FIRST_TIME_DISCOUNT
--
-- WHY THE STAGE-1 SEVEN ARE THE STAGE-1 SEVEN — D-015, RESTATED SO IT SURVIVES
-- ------------------------------------------------------------------------------------
-- All seven have requires_price_cut semantics that keep discount_cost at or near zero,
-- OR earn their cut from an increase in basket size. That is arithmetic necessity, not
-- caution: NET needs discount_cost = visits x discount x P(redeem); P(redeem) comes
-- from holdback data; holdback data needs sends; sends need NET > 0. The loop cannot
-- bootstrap unless the first mechanisms cost ~nothing. Enabling DISCOUNT_PCT at Stage 1
-- "for flexibility" reintroduces that circularity and it will present as a tuning
-- problem for months.
--
-- HOW tier_viability WAS DERIVED FROM plans/offers.md's T1-T4
-- ------------------------------------------------------------------------------------
-- D-054's collapse: T1 -> BUDGET, T2+T4 -> MID, T3 -> LUXURY, chain size dropped
-- ("it is not a property of an offer"). Where T2 and T4 disagree, **T2 wins**: T2
-- ("Mid-Market") is a price-band rating, while T4 ("Enterprise Chains") is contaminated
-- by exactly the chain-scale reasoning D-054 discards. Recorded because it is a
-- judgment call a later reader would otherwise have to re-derive: e.g. DISCOUNT_CASH is
-- T2 Medium / T4 Low, and MID is seeded MEDIUM, not LOW.
--
-- Only SUBSCRIPTION carries an UNVIABLE (offers.md rates it Unviable at T1), which is
-- the one row where D-054's tier gate `tier_viability ->> pricing_tier <> 'UNVIABLE'`
-- actually fires today.
--
-- WHY DISABLED ROWS ALSO CARRY THEIR CAPABILITY REQUIREMENT
-- ------------------------------------------------------------------------------------
-- Defence in depth, and it matches doc 08 §6's own framing that these offers "drop out
-- MECHANICALLY, not by instruction." If a future session flips is_enabled_globally to
-- TRUE without building the underlying data, requires_salon_capabilities still gates
-- them, because the capability resolver never emits those strings (D-055 is explicit
-- that HAS_LOYALTY gets NO resolver at all in Phase 1, precisely so nothing can
-- mis-wire customer credit to the message wallet). Two independent gates, and flipping
-- one does not silently ship a broken promise.
--
-- HOW TO RUN: whole file, one execution, AFTER ai_02 (which creates the table).
-- Idempotent: ON CONFLICT (code) DO UPDATE, so re-running corrects drift rather than
-- erroring -- the same posture as the generated festival seed.
-- ====================================================================================

INSERT INTO ai.offer_catalog (
    code, display_name, mechanism_class,
    requires_salon_capabilities, requires_customer_traits, forbidden_customer_traits,
    min_data_maturity, margin_risk, brand_risk,
    erodes_price_perception, requires_price_cut, tier_viability,
    owned_by_workflow, template_code, is_enabled_globally, disabled_reason
) VALUES

-- ------------------------------------------------------------------------------------
-- STAGE 1 — LIVE. Seven mechanisms, all runnable on derived capabilities alone, so the
-- engine works before the owner answers anything (doc 09 §9).
-- ------------------------------------------------------------------------------------

-- offers.md #3. The Stage-1 workhorse: costs idle labour already paid for, so
-- discount_cost ~= 0 and NET > 0 is nearly automatic (D-015). Reads as a gift.
('ADDON_FREE', 'Free service add-on', 'ADDON_FREE',
 ARRAY['HAS_ADDON_CANDIDATE'], '{}', '{}',
 1, 'VERY_LOW', 'VERY_LOW',
 FALSE, FALSE, '{"BUDGET":"HIGH","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #5. Priced as an exclusive package rather than a service cut, which is why
-- erodes_price_perception is FALSE despite requires_price_cut being TRUE.
('BUNDLE_SUITE', 'Bundled service suite', 'BUNDLE',
 ARRAY['HAS_MULTI_CATEGORY_CATALOG'], '{}', '{}',
 1, 'LOW', 'LOW',
 FALSE, TRUE, '{"BUDGET":"MEDIUM","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #7. 02-final-callback.md §5 names this "best" alongside ADDON_FREE for
-- preserving price integrity: the cut buys a calendar commitment, not goodwill.
('REBOOKING_INCENTIVE', 'Re-booking incentive', 'THRESHOLD',
 ARRAY['HAS_APPOINTMENTS'], '{}', '{}',
 1, 'LOW', 'LOW',
 FALSE, TRUE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #10. Rewards higher spend rather than discounting the baseline service, so
-- the margin is offset by basket size -- offers.md's own reasoning for Low brand risk.
('SPEND_THRESHOLD', 'Tiered spend threshold', 'THRESHOLD',
 '{}', '{}', '{}',
 1, 'MEDIUM', 'LOW',
 FALSE, TRUE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #16. Locks volume commitment on one service.
('VOLUME_PACKAGE', 'Quantity / volume package', 'BUNDLE',
 '{}', '{}', '{}',
 1, 'MEDIUM', 'MEDIUM',
 TRUE, TRUE, '{"BUDGET":"MEDIUM","MID":"HIGH","LUXURY":"MEDIUM"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #23. Charges MORE at a reduced differential, so requires_price_cut is
-- FALSE -- the booked service's price is never cut, only the upgrade delta is.
-- Minimal margin risk for exactly that reason.
('UPGRADE_DIFFERENTIAL', 'Upgrade differential', 'UPGRADE',
 ARRAY['HAS_TIERED_CATALOG'], '{}', '{}',
 1, 'MINIMAL', 'VERY_LOW',
 FALSE, FALSE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #24. Same family as REBOOKING_INCENTIVE; distinct row because the trigger
-- differs (checkout with no future booking, vs. an explicit rebooking prompt).
('BOUNCEBACK_VOUCHER', 'Bounce-back voucher', 'THRESHOLD',
 '{}', '{}', '{}',
 1, 'LOW', 'LOW',
 FALSE, TRUE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- ------------------------------------------------------------------------------------
-- STAGE 2 — LIVE ONLY ONCE HOLDBACK DATA EXISTS (min_data_maturity = 2). These three
-- cost real cash, so D-015's bootstrap argument keeps them out of Stage 1.
-- ------------------------------------------------------------------------------------

-- offers.md #1. High margin risk (erodes cash profit directly), high brand risk
-- (trains clients to wait for cash cuts).
('DISCOUNT_CASH', 'Flat cash discount', 'DISCOUNT_CASH',
 '{}', '{}', '{}',
 2, 'HIGH', 'HIGH',
 TRUE, TRUE, '{"BUDGET":"HIGH","MID":"MEDIUM","LUXURY":"LOW"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #2. The canonical erodes_price_perception = TRUE row, and the one doc 09 §9
-- uses to illustrate that one catalog row yields 20% at a budget salon and 8% at a
-- luxury one -- and never appears at all where brand_posture = 'PREMIUM_PROTECTED'.
('DISCOUNT_PCT', 'Percentage discount', 'DISCOUNT_PCT',
 '{}', '{}', '{}',
 2, 'HIGH', 'HIGH',
 TRUE, TRUE, '{"BUDGET":"HIGH","MID":"MEDIUM","LUXURY":"LOW"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', TRUE, NULL),

-- offers.md #4. Recovers revenue from otherwise-empty hours, so margin risk is Low
-- even though it is a real price cut -- acceptable when framed as time-specific.
('OFFPEAK_YIELD', 'Off-peak yield pricing', 'YIELD_TIME',
 ARRAY['HAS_APPOINTMENTS'], '{}', '{}',
 2, 'LOW', 'MEDIUM',
 TRUE, TRUE, '{"BUDGET":"LOW","MID":"MEDIUM","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_quiet_hours_v1', TRUE, NULL),

-- ------------------------------------------------------------------------------------
-- OWNER-TRIGGERED — never selected by a background scan. Enabled, because the owner
-- may fire it deliberately from the UI when a cancellation opens a same-day slot; the
-- background finders simply never propose it (no finder claims YIELD_TIME on a
-- same-day trigger, and there is no cancellation webhook -- README §6's "candidates
-- deliberately not built yet").
-- ------------------------------------------------------------------------------------

-- offers.md #11.
('FLASH_LASTMIN', 'Last-minute flash deal', 'YIELD_TIME',
 ARRAY['HAS_APPOINTMENTS'], '{}', '{}',
 1, 'LOW', 'MEDIUM',
 TRUE, TRUE, '{"BUDGET":"MEDIUM","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_quiet_hours_v1', TRUE, NULL),

-- ------------------------------------------------------------------------------------
-- OFF — NO DATA. Ten mechanisms whose underlying data does not exist in migrations
-- 001-024. Each keeps its capability requirement as a second, independent gate.
-- ------------------------------------------------------------------------------------

-- offers.md #6. The one row with an UNVIABLE tier (offers.md: Unviable at T1).
('SUBSCRIPTION', 'Monthly subscription', 'SUBSCRIPTION',
 ARRAY['HAS_SUBSCRIPTION'], '{}', '{}',
 3, 'LOW', 'VERY_LOW',
 FALSE, TRUE, '{"BUDGET":"UNVIABLE","MID":"LOW","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no recurring-billing or entitlement storage exists; subscription_tier is Hivance billing, not a salon product'),

-- offers.md #8. Triggers on NPS >= 9, and no per-customer satisfaction score exists
-- anywhere (salon_profiles.google_rating is a cached BRANCH-level Google aggregate).
('REFERRAL_TWO_SIDED', 'Double-sided referral', 'REFERRAL',
 ARRAY['HAS_REFERRAL_TRACKING','HAS_NPS'], '{}', '{}',
 3, 'MEDIUM', 'LOW',
 FALSE, TRUE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no referral attribution and no per-customer NPS exist; nothing can link a new customer to a referrer'),

-- offers.md #13.
('REFERRAL_ONE_SIDED', 'Single-sided referral voucher', 'REFERRAL',
 ARRAY['HAS_REFERRAL_TRACKING','HAS_NPS'], '{}', '{}',
 3, 'LOW', 'LOW',
 FALSE, TRUE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no referral attribution and no per-customer NPS exist; nothing can link a new customer to a referrer'),

-- offers.md #9. catalog_type has a 'PRODUCT' value but nothing in the codebase ever
-- inserts or reads one, and there is no inventory table of any kind.
('RETAIL_GWP', 'Retail gift-with-purchase', 'GIFT',
 ARRAY['HAS_RETAIL'], '{}', '{}',
 2, 'LOW', 'VERY_LOW',
 FALSE, FALSE, '{"BUDGET":"LOW","MID":"MEDIUM","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no retail inventory exists; catalog_type PRODUCT is never written by any code path'),

-- offers.md #17.
('MINI_SAMPLE', 'Free trial / mini sample', 'GIFT',
 ARRAY['HAS_RETAIL'], '{}', '{}',
 2, 'MINIMAL', 'VERY_LOW',
 FALSE, FALSE, '{"BUDGET":"LOW","MID":"MEDIUM","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no retail inventory exists; catalog_type PRODUCT is never written by any code path'),

-- offers.md #18. doc 09 §9: guest count "was searched for and is absent -- no
-- guest/party_size/num_guests column anywhere in migrations 001-024".
('GROUP_PARTY', 'Group / party offer', 'BUNDLE',
 ARRAY['HAS_GUEST_COUNT'], '{}', '{}',
 2, 'MEDIUM', 'LOW',
 FALSE, TRUE, '{"BUDGET":"LOW","MID":"MEDIUM","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no guest-count column exists on appointments; a party size cannot be detected'),

-- offers.md #19. D-055, verbatim reason. HAS_LOYALTY deliberately has NO resolver in
-- Phase 1 so nothing can mis-wire message-send credit to customer credit.
('LOYALTY_POINTS', 'Loyalty points accumulation', 'LOYALTY',
 ARRAY['HAS_LOYALTY'], '{}', '{}',
 3, 'LOW', 'VERY_LOW',
 FALSE, FALSE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no balance storage exists; flip when the wallet ships'),

-- offers.md #20. D-055.
('PREPAID_PASS', 'Prepaid service pass', 'PREPAID',
 ARRAY['HAS_PREPAID'], '{}', '{}',
 3, 'LOW', 'LOW',
 FALSE, TRUE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no balance storage exists; flip when the wallet ships'),

-- offers.md #21. D-055.
('GIFT_CARD_BONUS', 'Gift card purchase bonus', 'PREPAID',
 ARRAY['HAS_GIFT_CARDS'], '{}', '{}',
 3, 'LOW', 'LOW',
 FALSE, FALSE, '{"BUDGET":"LOW","MID":"MEDIUM","LUXURY":"HIGH"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no balance storage exists; flip when the wallet ships'),

-- offers.md #22. Triggers on app-engagement events that are not recorded anywhere, and
-- doc 09 §9 uses this row as its example of a mechanism that damages luxury brands --
-- hence LOW at LUXURY even while disabled.
('MYSTERY_OFFER', 'Mystery / scratch-and-win offer', 'GAMIFIED',
 ARRAY['HAS_APP_ENGAGEMENT'], '{}', '{}',
 3, 'LOW', 'MEDIUM',
 TRUE, TRUE, '{"BUDGET":"MEDIUM","MID":"HIGH","LUXURY":"LOW"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no app-engagement or online-checkout event stream exists to trigger a reveal'),

-- ------------------------------------------------------------------------------------
-- OFF — ANOTHER WORKFLOW OWNS IT. These three are real, deliverable mechanisms; they
-- are off in the SHARED menu because a dedicated finder owns each trigger, and letting
-- the shared menu also offer them would double-target the same moment.
-- ------------------------------------------------------------------------------------

-- offers.md #12. owned_by_workflow = 'birthday': 01-birthday.md §5 biases that finder
-- toward ADDON_FREE/UPGRADE and explicitly away from cash discounts, and it composes
-- its own copy in hivance_birthday_treat_v1.
('BIRTHDAY_MILESTONE', 'Birthday / milestone gift', 'GIFT',
 '{}', '{}', '{}',
 1, 'MEDIUM', 'VERY_LOW',
 FALSE, FALSE, '{"BUDGET":"LOW","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 'birthday', 'hivance_birthday_treat_v1', FALSE,
 'the birthday finder owns this trigger; offering it from the shared menu would double-target the same occasion'),

-- offers.md #14. owned_by_workflow = 'churned': 03-churned.md §5 calls this the ONE
-- class where a real discount is the right instrument, and it carries the "usual
-- service" variable hivance_we_miss_you_v1 needs.
('WINBACK_LAPSED', 'Win-back / lapsed customer offer', 'DISCOUNT_CASH',
 '{}', '{}', '{}',
 1, 'MEDIUM', 'LOW',
 TRUE, TRUE, '{"BUDGET":"HIGH","MID":"HIGH","LUXURY":"HIGH"}'::jsonb,
 'churned', 'hivance_we_miss_you_v1', FALSE,
 'the churned finder owns this trigger; offering it from the shared menu would double-target a lapsed customer'),

-- offers.md #15. owned_by_workflow stays NULL: NO finder owns first visits -- the
-- first-visit follow-up is named in opportunities/README.md §6 as a sixth finder
-- nobody has built. requires_customer_traits = {IS_FIRST_VISIT} is what makes it drop
-- out MECHANICALLY from every existing finder's menu (doc 08 §6), since this workflow
-- only ever sees customers with visit_count >= 1.
('FIRST_TIME_DISCOUNT', 'First-time client discount', 'DISCOUNT_PCT',
 '{}', ARRAY['IS_FIRST_VISIT'], '{}',
 1, 'MEDIUM', 'LOW',
 TRUE, TRUE, '{"BUDGET":"HIGH","MID":"HIGH","LUXURY":"MEDIUM"}'::jsonb,
 NULL, 'hivance_salon_offer_v1', FALSE,
 'no first-visit finder exists (opportunities/README.md §6); every current finder targets returning customers only')

ON CONFLICT (code) DO UPDATE SET
    display_name                = EXCLUDED.display_name,
    mechanism_class              = EXCLUDED.mechanism_class,
    requires_salon_capabilities  = EXCLUDED.requires_salon_capabilities,
    requires_customer_traits     = EXCLUDED.requires_customer_traits,
    forbidden_customer_traits    = EXCLUDED.forbidden_customer_traits,
    min_data_maturity            = EXCLUDED.min_data_maturity,
    margin_risk                  = EXCLUDED.margin_risk,
    brand_risk                   = EXCLUDED.brand_risk,
    erodes_price_perception      = EXCLUDED.erodes_price_perception,
    requires_price_cut           = EXCLUDED.requires_price_cut,
    tier_viability               = EXCLUDED.tier_viability,
    owned_by_workflow            = EXCLUDED.owned_by_workflow,
    template_code                = EXCLUDED.template_code,
    is_enabled_globally          = EXCLUDED.is_enabled_globally,
    disabled_reason              = EXCLUDED.disabled_reason;

-- ------------------------------------------------------------------------------------
-- VERIFICATION — every count below is asserted, not eyeballed.
-- ------------------------------------------------------------------------------------
DO $$
DECLARE
    v_total INT;
    v_enabled INT;
    v_stage1 INT;
    v_bad_tier INT;
    v_bad_reason INT;
BEGIN
    SELECT count(*) INTO v_total FROM ai.offer_catalog;
    IF v_total <> 24 THEN
        RAISE EXCEPTION 'ai_09 FAILED: expected 24 catalog rows, found %', v_total;
    END IF;

    -- 7 Stage-1 + 3 Stage-2 + 1 owner-triggered = 11 enabled (doc 08 §6's "~11-code
    -- live menu"), 13 disabled.
    SELECT count(*) INTO v_enabled FROM ai.offer_catalog WHERE is_enabled_globally;
    IF v_enabled <> 11 THEN
        RAISE EXCEPTION 'ai_09 FAILED: expected 11 globally enabled rows, found %', v_enabled;
    END IF;

    SELECT count(*) INTO v_stage1 FROM ai.offer_catalog
     WHERE is_enabled_globally AND min_data_maturity <= 1;
    IF v_stage1 <> 8 THEN
        -- 7 Stage-1 background offers + FLASH_LASTMIN (owner-triggered, also maturity 1).
        RAISE EXCEPTION 'ai_09 FAILED: expected 8 rows at maturity <= 1 (7 Stage-1 + FLASH_LASTMIN), found %', v_stage1;
    END IF;

    -- Every tier_viability must carry all three real pricing_tier keys, or D-054's
    -- gate silently evaluates NULL <> 'UNVIABLE' = NULL and the row vanishes from
    -- every menu without explanation.
    SELECT count(*) INTO v_bad_tier FROM ai.offer_catalog
     WHERE NOT (tier_viability ? 'BUDGET' AND tier_viability ? 'MID' AND tier_viability ? 'LUXURY');
    IF v_bad_tier > 0 THEN
        RAISE EXCEPTION 'ai_09 FAILED: % row(s) missing a BUDGET/MID/LUXURY key in tier_viability', v_bad_tier;
    END IF;

    -- Backstop on ai_02's CHECK: every disabled row explains itself.
    SELECT count(*) INTO v_bad_reason FROM ai.offer_catalog
     WHERE NOT is_enabled_globally AND (disabled_reason IS NULL OR btrim(disabled_reason) = '');
    IF v_bad_reason > 0 THEN
        RAISE EXCEPTION 'ai_09 FAILED: % disabled row(s) carry no disabled_reason', v_bad_reason;
    END IF;

    RAISE NOTICE 'ai_09 OK: 24 rows, 11 enabled (8 at maturity<=1), 13 disabled each with a reason';
END $$;

-- Further manual checks:
-- 1) The Stage-1 seven, by name:
--      SELECT code FROM ai.offer_catalog WHERE is_enabled_globally AND min_data_maturity = 1
--       AND code <> 'FLASH_LASTMIN' ORDER BY code;
--    EXPECTED: ADDON_FREE BOUNCEBACK_VOUCHER BUNDLE_SUITE REBOOKING_INCENTIVE
--              SPEND_THRESHOLD UPGRADE_DIFFERENTIAL VOLUME_PACKAGE
--
-- 2) D-054's brand veto has something to bite on -- expect DISCOUNT_CASH, DISCOUNT_PCT,
--    OFFPEAK_YIELD, FLASH_LASTMIN, VOLUME_PACKAGE, MYSTERY_OFFER, WINBACK_LAPSED,
--    FIRST_TIME_DISCOUNT:
--      SELECT code FROM ai.offer_catalog WHERE erodes_price_perception ORDER BY code;
--
-- 3) The tier gate fires on exactly one row today:
--      SELECT code FROM ai.offer_catalog WHERE tier_viability ->> 'BUDGET' = 'UNVIABLE';
--    EXPECTED: SUBSCRIPTION
--
-- 4) The three D-055 wallet-dependent codes share one reason string verbatim:
--      SELECT code, disabled_reason FROM ai.offer_catalog
--       WHERE disabled_reason = 'no balance storage exists; flip when the wallet ships';
--    EXPECTED: LOYALTY_POINTS, PREPAID_PASS, GIFT_CARD_BONUS
-- ====================================================================================

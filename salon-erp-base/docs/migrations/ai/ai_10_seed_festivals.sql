-- ============================================================================
-- ai_10_seed_festivals.sql — festival identities and dated instances
--
-- GENERATED FILE. Do not edit by hand.
--   source:    docs/data/festivals.csv
--              festival_calendar_2026.csv
--              festival_calendar_2027.csv
--              festival_calendar_2028.csv
--   generator: scripts/build_festival_seed.mjs
--   generated: 2026-08-08
--
-- Re-generate with:  node scripts/build_festival_seed.mjs
--
-- WHY THIS IS SEEDED AND NOT FETCHED FROM AN API
-- ---------------------------------------------------------------------------
-- No API knows the question. The fact the engine needs is "does grooming demand spike for a
-- women's salon in Pune", not "is 20 October a public holiday" — and the salon-critical dates
-- (Karwa Chauth, Gudi Padwa, Ganesh visarjan, wedding muhurat) are the ones free tiers handle
-- worst, being lunar and regional. Every date below carries a source_url; the generator
-- refuses to emit a row without one.
--
-- Idempotent: ON CONFLICT DO UPDATE throughout, so re-applying corrects drift rather than
-- erroring. Safe to run on a database that already has last year's seed.
--
-- SCHEMA CONTRACT: ai_07_festivals.sql must create ai.festivals and ai.festival_calendar with
-- exactly these columns. If the two disagree, this file fails to apply — which is the right
-- place to find out.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Gate A of the three-gate sensitivity model needs to compare a festival's region_scope
-- against salon_profiles.state. That column is FREE TEXT: ProfileTab.tsx:226 is a plain
-- 100-char input with the placeholder "Maharashtra", stored as state.trim() || null. So it
-- holds "Maharashtra", "maharashtra", "MH", or NULL — and a direct comparison against
-- ARRAY['MH'] matches nothing.
--
-- ai.state_code() normalises it. Unrecognised or NULL returns NULL, which fails the region
-- test: a salon that never filled in its address gets capacity-framed copy, never a regional
-- greeting. Fail closed.
--
-- IMMUTABLE so it can be used in an index or a generated column later.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ai.state_code(p_state TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_key TEXT;
BEGIN
    IF p_state IS NULL THEN RETURN NULL; END IF;

    -- lowercase, drop everything that is not a letter: "M.H. " and "Madhya  Pradesh" both work
    v_key := regexp_replace(lower(p_state), '[^a-z]', '', 'g');
    IF v_key = '' THEN RETURN NULL; END IF;

    RETURN CASE v_key
        WHEN 'an' THEN 'AN'
        WHEN 'andamanandnicobarislands' THEN 'AN'
        WHEN 'andamannicobar' THEN 'AN'
        WHEN 'ap' THEN 'AP'
        WHEN 'andhrapradesh' THEN 'AP'
        WHEN 'ar' THEN 'AR'
        WHEN 'arunachalpradesh' THEN 'AR'
        WHEN 'as' THEN 'AS'
        WHEN 'assam' THEN 'AS'
        WHEN 'br' THEN 'BR'
        WHEN 'bihar' THEN 'BR'
        WHEN 'ch' THEN 'CH'
        WHEN 'chandigarh' THEN 'CH'
        WHEN 'cg' THEN 'CG'
        WHEN 'chhattisgarh' THEN 'CG'
        WHEN 'chattisgarh' THEN 'CG'
        WHEN 'dl' THEN 'DL'
        WHEN 'delhi' THEN 'DL'
        WHEN 'newdelhi' THEN 'DL'
        WHEN 'nctofdelhi' THEN 'DL'
        WHEN 'nationalcapitalterritoryofdelhi' THEN 'DL'
        WHEN 'ga' THEN 'GA'
        WHEN 'goa' THEN 'GA'
        WHEN 'gj' THEN 'GJ'
        WHEN 'gujarat' THEN 'GJ'
        WHEN 'hr' THEN 'HR'
        WHEN 'haryana' THEN 'HR'
        WHEN 'hp' THEN 'HP'
        WHEN 'himachalpradesh' THEN 'HP'
        WHEN 'jk' THEN 'JK'
        WHEN 'jammuandkashmir' THEN 'JK'
        WHEN 'jammukashmir' THEN 'JK'
        WHEN 'jh' THEN 'JH'
        WHEN 'jharkhand' THEN 'JH'
        WHEN 'ka' THEN 'KA'
        WHEN 'karnataka' THEN 'KA'
        WHEN 'kl' THEN 'KL'
        WHEN 'kerala' THEN 'KL'
        WHEN 'la' THEN 'LA'
        WHEN 'ladakh' THEN 'LA'
        WHEN 'mp' THEN 'MP'
        WHEN 'madhyapradesh' THEN 'MP'
        WHEN 'mh' THEN 'MH'
        WHEN 'maharashtra' THEN 'MH'
        WHEN 'mn' THEN 'MN'
        WHEN 'manipur' THEN 'MN'
        WHEN 'ml' THEN 'ML'
        WHEN 'meghalaya' THEN 'ML'
        WHEN 'mz' THEN 'MZ'
        WHEN 'mizoram' THEN 'MZ'
        WHEN 'nl' THEN 'NL'
        WHEN 'nagaland' THEN 'NL'
        WHEN 'od' THEN 'OD'
        WHEN 'odisha' THEN 'OD'
        WHEN 'orissa' THEN 'OD'
        WHEN 'py' THEN 'PY'
        WHEN 'puducherry' THEN 'PY'
        WHEN 'pondicherry' THEN 'PY'
        WHEN 'pb' THEN 'PB'
        WHEN 'punjab' THEN 'PB'
        WHEN 'rj' THEN 'RJ'
        WHEN 'rajasthan' THEN 'RJ'
        WHEN 'sk' THEN 'SK'
        WHEN 'sikkim' THEN 'SK'
        WHEN 'tn' THEN 'TN'
        WHEN 'tamilnadu' THEN 'TN'
        WHEN 'tg' THEN 'TG'
        WHEN 'telangana' THEN 'TG'
        WHEN 'tr' THEN 'TR'
        WHEN 'tripura' THEN 'TR'
        WHEN 'up' THEN 'UP'
        WHEN 'uttarpradesh' THEN 'UP'
        WHEN 'uk' THEN 'UK'
        WHEN 'uttarakhand' THEN 'UK'
        WHEN 'uttaranchal' THEN 'UK'
        WHEN 'wb' THEN 'WB'
        WHEN 'westbengal' THEN 'WB'
        ELSE NULL
    END;
END;
$$;

REVOKE ALL ON FUNCTION ai.state_code(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai.state_code(TEXT) TO ai_worker;

-- ---------------------------------------------------------------------------
-- Identities — 21 rows. These almost never change: a festival's name, who
-- observes it, and which services it drives are not properties of any one year. No org_id;
-- this table is global, exactly like ai.offer_catalog.
--
-- def_mens / def_womens / def_unisex seed ai.branch_festival_importance from
-- branches.salon_type. A men's grooming salon does not care about Karwa Chauth; a women's
-- salon cares enormously. THE OWNER'S OVERRIDE ALWAYS WINS — these defaults exist so the
-- system is safe on day one, not because they are correct for every clientele.
--
-- sensitivity_class is Gate B. An IDENTITY_BOUND festival still runs; what is withheld is the
-- greeting, not the campaign. See opportunities/04-festival.md §2.5.
-- ---------------------------------------------------------------------------
INSERT INTO ai.festivals (
    festival_code, display_name, festival_group_code, region_scope, sensitivity_class,
    default_importance_mens, default_importance_womens, default_importance_unisex,
    service_categories, lead_days, is_range
) VALUES
  ('MAKAR_SANKRANTI', 'Makar Sankranti', NULL, ARRAY['ALL']::TEXT[], 'CULTURAL_BROAD', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'GROOMING']::TEXT[], 7, FALSE),
  ('VALENTINES_DAY', 'Valentine''s Day', NULL, ARRAY['ALL']::TEXT[], 'SECULAR', 'MINOR', 'MAJOR', 'MAJOR', ARRAY['HAIR', 'SKIN', 'NAILS']::TEXT[], 7, FALSE),
  ('MAHA_SHIVRATRI', 'Maha Shivratri', NULL, ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'NONE', 'MINOR', 'MINOR', ARRAY['HAIR', 'SKIN']::TEXT[], 7, FALSE),
  ('HOLI', 'Holi', NULL, ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MAJOR', 'MAJOR', ARRAY['HAIR', 'COLOUR', 'SKIN']::TEXT[], 10, FALSE),
  ('GUDI_PADWA', 'Gudi Padwa', NULL, ARRAY['MH']::TEXT[], 'REGIONAL_ONLY', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'GROOMING']::TEXT[], 7, FALSE),
  ('AKSHAYA_TRITIYA', 'Akshaya Tritiya', NULL, ARRAY['ALL']::TEXT[], 'CULTURAL_BROAD', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'SKIN', 'NAILS']::TEXT[], 7, FALSE),
  ('MOTHERS_DAY', 'Mother''s Day', NULL, ARRAY['ALL']::TEXT[], 'SECULAR', 'NONE', 'MAJOR', 'MINOR', ARRAY['HAIR', 'SKIN', 'NAILS']::TEXT[], 7, FALSE),
  ('RAKSHA_BANDHAN', 'Raksha Bandhan', NULL, ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'SKIN']::TEXT[], 7, FALSE),
  ('GANESH_CHATURTHI', 'Ganesh Chaturthi', 'GANESH_CLUSTER', ARRAY['MH', 'GA', 'KA', 'TG', 'AP']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MAJOR', 'MAJOR', ARRAY['HAIR', 'COLOUR', 'SKIN', 'GROOMING']::TEXT[], 14, FALSE),
  ('ANANT_CHATURDASHI', 'Anant Chaturdashi', 'GANESH_CLUSTER', ARRAY['MH', 'GA', 'KA']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'GROOMING']::TEXT[], 7, FALSE),
  ('DURGA_ASHTAMI', 'Durga Ashtami', 'NAVRATRI_CLUSTER', ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MAJOR', 'MAJOR', ARRAY['HAIR', 'COLOUR', 'SKIN', 'NAILS']::TEXT[], 10, FALSE),
  ('DUSSEHRA', 'Dussehra', 'NAVRATRI_CLUSTER', ARRAY['ALL']::TEXT[], 'CULTURAL_BROAD', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'GROOMING']::TEXT[], 7, FALSE),
  ('KARWA_CHAUTH', 'Karwa Chauth', NULL, ARRAY['DL', 'HR', 'PB', 'UP', 'RJ', 'MP', 'MH', 'UK', 'HP', 'CH']::TEXT[], 'IDENTITY_BOUND', 'NONE', 'MAJOR', 'MINOR', ARRAY['HAIR', 'COLOUR', 'SKIN', 'NAILS']::TEXT[], 10, FALSE),
  ('NARAK_CHATURDASHI', 'Narak Chaturdashi', 'DIWALI_CLUSTER', ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'SKIN', 'GROOMING']::TEXT[], 14, FALSE),
  ('DIWALI', 'Diwali', 'DIWALI_CLUSTER', ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MAJOR', 'MAJOR', 'MAJOR', ARRAY['HAIR', 'COLOUR', 'SKIN', 'GROOMING']::TEXT[], 14, FALSE),
  ('GOVARDHAN_PUJA', 'Govardhan Puja', 'DIWALI_CLUSTER', ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'GROOMING']::TEXT[], 14, FALSE),
  ('BHAI_DOOJ', 'Bhai Dooj', 'DIWALI_CLUSTER', ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'SKIN']::TEXT[], 14, FALSE),
  ('GURU_NANAK_JAYANTI', 'Guru Nanak Jayanti', NULL, ARRAY['PB', 'DL', 'HR', 'CH']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'GROOMING']::TEXT[], 7, FALSE),
  ('CHRISTMAS', 'Christmas', NULL, ARRAY['ALL']::TEXT[], 'IDENTITY_BOUND', 'MINOR', 'MINOR', 'MINOR', ARRAY['HAIR', 'COLOUR', 'SKIN', 'NAILS']::TEXT[], 10, FALSE),
  ('NEW_YEAR', 'New Year', NULL, ARRAY['ALL']::TEXT[], 'SECULAR', 'MAJOR', 'MAJOR', 'MAJOR', ARRAY['HAIR', 'COLOUR', 'SKIN', 'NAILS', 'GROOMING']::TEXT[], 10, FALSE),
  ('MUHURAT_SEASON', 'Wedding muhurat season', NULL, ARRAY['ALL']::TEXT[], 'SECULAR', 'MAJOR', 'MAJOR', 'MAJOR', ARRAY['HAIR', 'COLOUR', 'SKIN', 'NAILS', 'GROOMING']::TEXT[], 21, TRUE)
ON CONFLICT (festival_code) DO UPDATE SET
    display_name              = EXCLUDED.display_name,
    festival_group_code       = EXCLUDED.festival_group_code,
    region_scope              = EXCLUDED.region_scope,
    sensitivity_class         = EXCLUDED.sensitivity_class,
    default_importance_mens   = EXCLUDED.default_importance_mens,
    default_importance_womens = EXCLUDED.default_importance_womens,
    default_importance_unisex = EXCLUDED.default_importance_unisex,
    service_categories        = EXCLUDED.service_categories,
    lead_days                 = EXCLUDED.lead_days,
    is_range                  = EXCLUDED.is_range;

-- ---------------------------------------------------------------------------
-- Instances — 37 rows, 2026-08-08 through 2028-03-27.
-- This is the yearly two-hour job, and the only part of the festival data that changes.
--
-- Because branch importance is keyed (branch_id, festival_code) with NO DATE, inserting next
-- year's dates automatically inherits every branch's settings. Nothing to migrate, nothing to
-- re-ask.
--
-- 3 cluster(s) present: GANESH_CLUSTER, NAVRATRI_CLUSTER, DIWALI_CLUSTER.
-- DIWALI_CLUSTER is load-bearing, not an optimisation: in 2026 Narak Chaturdashi, Lakshmi Puja
-- and Diwali all fall on 2026-11-08, with Govardhan Puja on 11-10 and Bhai Dooj on 11-11.
-- Five named festivals in four days, three on one date. Grouping is the difference between one
-- message and five during the busiest week of the salon year.
-- ---------------------------------------------------------------------------
INSERT INTO ai.festival_calendar (
    festival_code, festival_date, end_date, source_url, source_note
) VALUES
  ('RAKSHA_BANDHAN', '2026-08-28', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=8', 'Shravana Shukla Purnima; listed as Raksha Bandhan and Rakhi; retrieved 2026-08-08'),
  ('GANESH_CHATURTHI', '2026-09-14', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=9', 'Bhadrapada Shukla Chaturthi; retrieved 2026-08-08'),
  ('ANANT_CHATURDASHI', '2026-09-25', NULL, 'https://www.drikpanchang.com/festivals/anant-chaturdashi/anant-chaturdashi-date-time.html?year=2026', 'Chaturdashi tithi ends 23:06 on 25 Sep 2026; Ganesh Visarjan; retrieved 2026-08-08'),
  ('DURGA_ASHTAMI', '2026-10-19', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=10', 'Ashwina Shukla Ashtami; shares date with Maha Navami; retrieved 2026-08-08'),
  ('DUSSEHRA', '2026-10-20', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=10', 'Ashwina Shukla Dashami; Vijayadashami; retrieved 2026-08-08'),
  ('KARWA_CHAUTH', '2026-10-29', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=10', 'Kartika Krishna Chaturthi; retrieved 2026-08-08'),
  ('DIWALI', '2026-11-08', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=11', 'Kartika Krishna Amavasya; Lakshmi Puja same date; cross-verified against Wikipedia Diwali infobox; retrieved 2026-08-08'),
  ('NARAK_CHATURDASHI', '2026-11-08', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=11', 'Kartika Krishna Chaturdashi; same date as Diwali this year; retrieved 2026-08-08'),
  ('GOVARDHAN_PUJA', '2026-11-10', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=11', 'Kartika Shukla Pratipada; retrieved 2026-08-08'),
  ('BHAI_DOOJ', '2026-11-11', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=11', 'Kartika Shukla Dwitiya; listed as Bhaiya Dooj; retrieved 2026-08-08'),
  ('GURU_NANAK_JAYANTI', '2026-11-24', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=11', 'Kartika Shukla Purnima; retrieved 2026-08-08'),
  ('CHRISTMAS', '2026-12-25', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2026&month=12', 'fixed Gregorian date; retrieved 2026-08-08'),
  ('NEW_YEAR', '2027-01-01', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=1', 'English New Year; fixed Gregorian date; retrieved 2026-08-08'),
  ('MAKAR_SANKRANTI', '2027-01-15', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=1', 'Dhanu to Makara transit of Sun; Pongal same date; retrieved 2026-08-08'),
  ('VALENTINES_DAY', '2027-02-14', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=2', 'fixed Gregorian date; retrieved 2026-08-08'),
  ('MAHA_SHIVRATRI', '2027-03-06', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=3', 'Phalguna Krishna Chaturdashi; retrieved 2026-08-08'),
  ('HOLI', '2027-03-22', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=3', 'Chaitra Krishna Pratipada; Holika Dahan 2027-03-21; retrieved 2026-08-08'),
  ('GUDI_PADWA', '2027-04-07', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=4', 'Chaitra Shukla Pratipada; Ugadi same date; retrieved 2026-08-08'),
  ('AKSHAYA_TRITIYA', '2027-05-09', NULL, 'https://www.drikpanchang.com/festivals/akshaya-tritiya/akshaya-tritiya-date-time.html?year=2027', 'Vaishakha Shukla Tritiya; New Delhi timings; retrieved 2026-08-08'),
  ('MOTHERS_DAY', '2027-05-09', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=5', '2nd Sunday of May; retrieved 2026-08-08'),
  ('RAKSHA_BANDHAN', '2027-08-17', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=8', 'Shravana Shukla Purnima; listed as Raksha Bandhan and Rakhi; retrieved 2026-08-08'),
  ('GANESH_CHATURTHI', '2027-09-04', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=9', 'Bhadrapada Shukla Chaturthi; retrieved 2026-08-08'),
  ('DURGA_ASHTAMI', '2027-10-07', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=10', 'Ashwina Shukla Ashtami; retrieved 2026-08-08'),
  ('DUSSEHRA', '2027-10-09', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=10', 'Ashwina Shukla Dashami; Vijayadashami; retrieved 2026-08-08'),
  ('KARWA_CHAUTH', '2027-10-18', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=10', 'Kartika Krishna Chaturthi; retrieved 2026-08-08'),
  ('NARAK_CHATURDASHI', '2027-10-28', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=10', 'Kartika Krishna Chaturdashi; retrieved 2026-08-08'),
  ('DIWALI', '2027-10-29', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=10', 'Kartika Krishna Amavasya; Lakshmi Puja same date; cross-verified against Wikipedia Diwali infobox; retrieved 2026-08-08'),
  ('GOVARDHAN_PUJA', '2027-10-30', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=10', 'Kartika Shukla Pratipada; retrieved 2026-08-08'),
  ('BHAI_DOOJ', '2027-10-31', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=10', 'Kartika Shukla Dwitiya; listed as Bhaiya Dooj; retrieved 2026-08-08'),
  ('GURU_NANAK_JAYANTI', '2027-11-14', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=11', 'Kartika Shukla Purnima; retrieved 2026-08-08'),
  ('CHRISTMAS', '2027-12-25', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2027&month=12', 'fixed Gregorian date; retrieved 2026-08-08'),
  ('NEW_YEAR', '2028-01-01', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2028&month=1', 'English New Year; fixed Gregorian date; retrieved 2026-08-08'),
  ('MAKAR_SANKRANTI', '2028-01-15', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2028&month=1', 'Dhanu to Makara transit of Sun; Pongal same date; retrieved 2026-08-08'),
  ('VALENTINES_DAY', '2028-02-14', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2028&month=2', 'fixed Gregorian date; retrieved 2026-08-08'),
  ('MAHA_SHIVRATRI', '2028-02-23', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2028&month=2', 'Phalguna Krishna Chaturdashi; retrieved 2026-08-08'),
  ('HOLI', '2028-03-11', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2028&month=3', 'Chaitra Krishna Pratipada; Holika Dahan 2028-03-10; retrieved 2026-08-08'),
  ('GUDI_PADWA', '2028-03-27', NULL, 'https://www.drikpanchang.com/calendars/indian/indiancalendar.html?year=2028&month=3', 'Chaitra Shukla Pratipada; Ugadi same date; retrieved 2026-08-08')
ON CONFLICT (festival_code, festival_date) DO UPDATE SET
    end_date    = EXCLUDED.end_date,
    source_url  = EXCLUDED.source_url,
    source_note = EXCLUDED.source_note;

-- ---------------------------------------------------------------------------
-- Identities with NO upcoming instance: MUHURAT_SEASON.
-- Not an error. MUHURAT_SEASON is the known case — wedding muhurat is a per-panchang date
-- range that appears on none of the festival calendars, and it is the highest-revenue window
-- in a salon's year. It needs its own source. Until then the staleness guard reports it
-- honestly rather than treating its absence as "no festivals coming".
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Verification. Both queries should return zero rows.
-- ---------------------------------------------------------------------------
-- an uncited date (should be impossible — the column is NOT NULL and the generator refuses):
--   SELECT * FROM ai.festival_calendar WHERE source_url IS NULL OR source_url = '';
-- an instance whose identity is missing:
--   SELECT c.* FROM ai.festival_calendar c
--     LEFT JOIN ai.festivals f USING (festival_code) WHERE f.festival_code IS NULL;
-- runway (must be at least 18 months out, else the gate fails OPEN):
--   SELECT max(festival_date) FROM ai.festival_calendar;

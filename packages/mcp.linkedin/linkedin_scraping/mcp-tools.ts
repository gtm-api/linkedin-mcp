// Entity: LinkedIn Scraping surface (gtm.service.linkedin)
// Source of truth: product/research/gtm.service.linkedin/entities/linkedin_scraping.md
// Format: registry v2, where each tool carries route metadata so the generic
// dispatcher can drive it. 21 run-now discovery verbs (one per matrix row) on
// the stateless /api/linkedin-scraping/* surface. Each pulls a one-shot LIVE
// list of OTHER entities off LinkedIn and returns it sync inline (≤120 s).
//
// 🛑 ONE TOOL PER SEARCH VERTICAL, `url` XOR `filters` (2026-08-08). Every
// search here used to ship as TWO tools, a by-url form and a by-params form,
// which is 16 tools for 8 jobs and exactly what product/KNOWLEDGE.md §4.10
// tells us not to do: one tool per action, the caller picks the scope, because
// fewer tools mean better tool-selection quality. The eight pairs are now eight
// tools that take EITHER a pasted search URL OR a structured filter object, and
// the groups, courses, products and schools verticals landed in that shape rather
// than as a ninth, tenth, eleventh and twelfth pair. The mount went 26 tools to
// 19 and gave back the raise its budget had taken; courses put it at 20, products
// at 21 and schools at 22, and it has been at 21 since 2026-08-09, when
// the separate comment-content method retired into get-post-comments, still under the platform
// default 25. Schools was the LAST node search vertical we did not mirror, so
// this list is now complete.
//
// The LEDGER did not merge with the surface. A url-addressed people search
// still writes DataRequestMethodEnum::SearchPeopleByUrl and a filters-addressed
// one still writes ::SearchPeopleByParams; the node still serves two verbs per
// vertical and the activity log still records which one ran. The controller
// picks the case from which field was filled. That asymmetry is deliberate: the
// ledger and auto-scrape taxonomies are finer than the route surface, and rows
// in linkedin_auto_scrapes.source_method depend on both halves surviving.
//
// Availability is code-authoritative: DataRequestMethodEnum::isImplemented()
// (== wireGetter() !== null) gates the §5.9 stub guard in
// DataRequestExecutionService (501 before any journal insert). ALL 21 of the 21
// methods are GA today, so this surface carries NO stub: the separate
// comment-content method was the last one and it did not ship, it retired into
// get-post-comments on 2026-08-09. param-id-lookup left that list on 2026-08-07, when the node
// shipped the flagship facet typeahead (GET /api/linkedin/typehead-linkedin);
// jobs and events joined the surface on 2026-08-08 against node verbs that had
// been live for longer than that, and groups and courses landed the same day,
// each already whole on the node side (both verbs plus the plugin rpc handler
// and the SDK parser).
// Every verb runs on the team's own connected accounts (§9.5, 2026-08-14
// own-accounts-only contract: pinned account runs or refuses 429; no pin means
// the service auto-picks a capable own account).
// Envelope is always 'action' (synchronous mcpAction; no async on this
// surface). Nothing is dangerous: scraping reads data (dangerous:false).
//
// One tool here pulls no list (2026-10-08): scrape_linkedin_build_search_url
// composes the URL of a people or company search from its filters and reads
// LinkedIn only through the typeaheads its text values need. It closes the gap
// between the three typeaheads, which answer ids, and the searches, which take
// ids but never show the URL they open.

import { z } from 'zod';
import type { ToolDefinition } from '@gtm/mcp-runtime/types';
import { usageMetaField, McpActionResponse } from '@gtm/mcp-shared';

// ═══════════════════════════════════════════════════════════════
// Shared request machinery (§9.5), spread into every verb.
// ═══════════════════════════════════════════════════════════════

const requestBase = {
  linkedin_account_sid: z.string().length(18).startsWith('ln_ac_').nullable().optional()
    .describe('Executor account (ln_ac_...). OPTIONAL everywhere on this surface. Given: the call runs on that account ONLY; a saturated or held scraping bucket refuses 429 bucket_saturated (with retry_after). Omitted: the service auto-picks one of your connected accounts with remaining capacity (SN verbs pick only Sales-Navigator seats; 422 no_connected_accounts when none is ready, 429 when all are at capacity).'),
  idempotency_key: z.string().max(128).nullable().optional()
    .describe('Ledger replay guard: a repeat call with the same (team, key) returns the stored outcome; no re-execution. Recommended on every search run. The KEY ALONE decides: the probe does not compare arguments, so reusing one key after changing the arguments hands back the FIRST result. On the twelve search verbs that matters twice over, because switching a call from filters to url (or back) under one key replays instead of running the new search. New search, new key. A target named by another key than the one the wire takes spends at most ONE resolve read, journaled under this key plus ":resolve" (sha256:<64 hex>:resolve past 120 characters), which a repeat replays; a stored read of another target never answers. While that read runs, a repeat is 429 target_resolve_in_progress (retry_after). A refusal after it names it (error.context.data_request_sid, target_resolved_via "browser").'),
} as const;

// ═══════════════════════════════════════════════════════════════
// Input value objects: the `filters` vocabularies (LinkedIn-ready wire
// values, passed through untranslated). At least one member non-empty.
//
// Each object below feeds EXACTLY ONE merged search tool, and each is the
// `filters` half of that tool's url XOR filters pair, so every describe opens
// with the same exclusivity sentence: the object schema is where an agent
// filling arguments actually reads, and the rule has to be in front of it
// there and not only in the tool description.
// ═══════════════════════════════════════════════════════════════

// The one sentence, spelled once. Prepended to every filters describe and
// mirrored in the url field below, so the two halves cannot state the rule
// differently.
const XOR = 'EXCLUSIVE with `url`: send filters OR url, never both (422) and never neither (422).';

const PeopleSearchFilters = z.object({
  keywords: z.string().max(256).nullable().optional().describe('Free-text query.'),
  first_name: z.string().max(100).nullable().optional(),
  last_name: z.string().max(100).nullable().optional(),
  title: z.string().max(256).nullable().optional().describe('Current-title keywords.'),
  company: z.string().max(256).nullable().optional().describe('Current-company keywords (free text; prefer current_companies).'),
  school: z.string().max(256).nullable().optional().describe('School free-text: this engine has no school-id facet, so lookup(type: "school") ids fit nowhere here.'),
  network: z.array(z.enum(['1st', '2nd', '3rd_plus'])).max(3).nullable().optional().describe('Relationship-degree facet; the node maps each degree onto the LinkedIn wire code (F/S/O) itself.'),
  locations: z.array(z.string()).max(10).nullable().optional().describe('Numeric geo ids, via lookup(type: "location").'),
  industries: z.array(z.string()).max(10).nullable().optional().describe('Numeric industry ids, via lookup(type: "industry").'),
  current_companies: z.array(z.string()).max(10).nullable().optional().describe('Numeric company ids, via lookup(type: "company").'),
  past_companies: z.array(z.string()).max(10).nullable().optional().describe('Numeric company ids. The typeahead has no past-company axis; lookup(type: "company") answers in what looks like the same org-id space, which is our reading of the wire rather than a verified mapping.'),
  service_categories: z.array(z.string()).max(10).nullable().optional().describe('Numeric service-category ids, via lookup(type: "service_category").'),
  connections_of: z.array(z.string()).max(10).nullable().optional().describe('Profile ids (ACoA…): people in these profiles’ connections. Via lookup(type: "connections").'),
  followers_of: z.array(z.string()).max(10).nullable().optional().describe('Profile ids (ACoA…): people following these profiles. Via lookup(type: "people").'),
  profile_languages: z.array(z.string()).max(10).nullable().optional().describe('ISO 639-1 language codes.'),
  open_to_volunteer: z.boolean().nullable().optional(),
}).describe(`${XOR} Regular people-search filters. At least one member must be non-empty. Members are LinkedIn-ready wire values (passed through untranslated), except network, whose degrees the node maps onto LinkedIn codes. lookup = scrape_linkedin_param_id_lookup, and each id-bearing member names the type it takes.`);

// One selected chip in an SN typeahead facet - the node FilterValue verbatim.
// id comes from scrape_linkedin_sales_nav_param_id_lookup (the member's describe
// names the lookup type); exclude flips the chip to a negative filter.
//
// 🛑 Free text is real on the job titles and the companies ONLY. Measured live
// on a seat (2026-10-08): a text-only title or company chip changes the page,
// while a text-only location, headquarters region, industry or school chip
// leaves it exactly as it was without the filter. So the free-text members take
// SnFacetValue (an id or a text) and every other typeahead member takes
// SnIdFacetValue (the id required; the backend answers a text-only value there
// with 422 facet_id_required).
const SnFacetValue = z.object({
  id: z.string().max(128).nullable().optional().describe('Opaque SN facet id, VERBATIM from scrape_linkedin_sales_nav_param_id_lookup.'),
  text: z.string().max(256).nullable().optional().describe('Free text when no id is given (SN matches it on titles and companies), else the id\'s label.'),
  exclude: z.boolean().nullable().optional().describe('true → EXCLUDED (negative filter); omitted/false → INCLUDED.'),
}).describe('One facet value: at least one of id / text.');

const SnIdFacetValue = SnFacetValue.extend({
  id: z.string().max(128).describe('Opaque SN facet id, VERBATIM from scrape_linkedin_sales_nav_param_id_lookup. REQUIRED: LinkedIn ignores a value without its id on this facet.'),
  text: z.string().max(256).nullable().optional().describe('The id\'s label, optional.'),
}).describe('One facet value, by id.');

const snFacet = (desc: string) => z.array(SnFacetValue).max(10).nullable().optional().describe(desc);
const snIdFacet = (desc: string) => z.array(SnIdFacetValue).max(10).nullable().optional().describe(desc);

const TENURE_LEGEND = "'1' <1 year, '2' 1-2, '3' 3-5, '4' 6-10, '5' 10+ years";
const TENURE_IDS = ['1', '2', '3', '4', '5'] as const;
const SN_FUNCTION_IDS = Array.from({ length: 26 }, (_, i) => String(i + 1)) as [string, ...string[]];
const SN_FUNCTION_LEGEND =
  "'1' Accounting, '2' Administrative, '3' Arts and Design, '4' Business Development, '5' Community and Social Services, "
  + "'6' Consulting, '7' Education, '8' Engineering, '9' Entrepreneurship, '10' Finance, '11' Healthcare Services, "
  + "'12' Human Resources, '13' Information Technology, '14' Legal, '15' Marketing, '16' Media and Communication, "
  + "'17' Military and Protective Services, '18' Operations, '19' Product Management, '20' Program and Project Management, "
  + "'21' Purchasing, '22' Quality Assurance, '23' Real Estate, '24' Research, '25' Sales, '26' Customer Success and Support";

const SalesNavPeopleSearchFilters = z.object({
  keywords: z.string().max(256).nullable().optional(),
  first_name: z.string().max(100).nullable().optional().describe('Text-only wire facet (no id space).'),
  last_name: z.string().max(100).nullable().optional().describe('Text-only wire facet (no id space).'),
  // Typeahead facets - [{id, text, exclude}] values; lookup type named per member.
  current_titles: snFacet('Current job titles. Ids via lookup(type: "TITLE") (numeric, e.g. "5" Director) - or just free text: [{text: "VP Marketing"}].'),
  past_titles: snFacet('Past job titles. Ids via lookup(type: "TITLE") or free text.'),
  locations: snIdFacet('Person geography, by id via lookup(type: "BING_GEO") (e.g. "103644278" United States); regions like DACH/EMEA exist too.'),
  company_headquarters: snIdFacet('CURRENT COMPANY HQ region (not the person’s own location), by id via lookup(type: "BING_GEO").'),
  industries: snIdFacet('Industries, by id via lookup(type: "INDUSTRY") (numeric).'),
  current_companies: snFacet('Current employer. Ids via lookup(type: "COMPANY_WITH_LIST") - id shape urn:li:organization:N - or free text. exclude: true is the classic "not my customers" move.'),
  past_companies: snFacet('Past employer. Ids via lookup(type: "COMPANY_WITH_LIST") or free text.'),
  groups: snIdFacet('LinkedIn group membership, by id via lookup(type: "GROUP").'),
  schools: snIdFacet('Schools attended, by id via lookup(type: "SCHOOL").'),
  // Static closed-enum facets - full id sets inline, NO lookup call needed. A negative
  // selection is expressed by including the complement (the sets are closed).
  seniority_levels: z.array(z.enum(['100', '110', '120', '130', '200', '210', '220', '300', '310', '320'])).max(10).nullable().optional()
    .describe("SENIORITY_V2: '100' In Training, '110' Entry Level, '120' Senior, '130' Strategic, '200' Entry Level Manager, '210' Experienced Manager, '220' Director, '300' Vice President, '310' CXO, '320' Owner/Partner."),
  functions: z.array(z.enum(SN_FUNCTION_IDS)).max(10).nullable().optional().describe(`Job function: ${SN_FUNCTION_LEGEND}.`),
  years_in_current_company: z.array(z.enum(TENURE_IDS)).max(5).nullable().optional().describe(`Tenure at current company: ${TENURE_LEGEND}.`),
  years_in_current_position: z.array(z.enum(TENURE_IDS)).max(5).nullable().optional().describe(`Tenure in current position: ${TENURE_LEGEND}.`),
  years_of_experience: z.array(z.enum(TENURE_IDS)).max(5).nullable().optional().describe(`Total career length: ${TENURE_LEGEND}.`),
  company_headcounts: z.array(z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'])).max(10).nullable().optional()
    .describe("Company size: 'A' Self-employed, 'B' 1-10, 'C' 11-50, 'D' 51-200, 'E' 201-500, 'F' 501-1000, 'G' 1001-5000, 'H' 5001-10000, 'I' 10001+."),
  company_types: z.array(z.enum(['C', 'P', 'N', 'D', 'S', 'E', 'O', 'G'])).max(10).nullable().optional()
    .describe("Company type: 'C' Public, 'P' Privately Held, 'N' Non-profit, 'D' Educational, 'S' Partnership, 'E' Self-Employed, 'O' Self-Owned, 'G' Government."),
  profile_languages: z.array(z.enum(['ar', 'en', 'es', 'pt', 'zh', 'fr', 'it', 'ru', 'de', 'nl', 'tr', 'tl', 'pl', 'ko', 'ja', 'ms', 'no', 'da', 'ro', 'sv', 'in', 'cs'])).max(10).nullable().optional()
    .describe('Profile language, ISO 639-1.'),
  network: z.array(z.enum(['F', 'S', 'A', 'O'])).max(4).nullable().optional()
    .describe("Relationship degree: 'F' 1st, 'S' 2nd, 'A' group members, 'O' 3rd+."),
  connections_of: z.array(z.string().max(64)).max(10).nullable().optional()
    .describe('People connected to these members. Tokens (ACwA…) via lookup(type: "CONNECTION_OF").'),
}).describe(`${XOR} Sales Navigator people-search filters, the COMPLETE SN facet vocabulary. At least one member must be non-empty. lookup = scrape_linkedin_sales_nav_param_id_lookup.`);

// One chip in a Recruiter (talent) search facet - the node RecruiterFacetValue
// verbatim. id comes from scrape_linkedin_recruiter_param_id_lookup (the member's
// describe names the kind); text is the chip label (and a free-text search term
// on the title / skill / company / postal-code facets); exclude negates the chip,
// required makes it a must-have, scope is the facet's own axis.
const RecruiterFacetValue = z.object({
  id: z.string().max(128).nullable().optional().describe('The typeahead row id VERBATIM (urn:li:ts_*:N; the lowercase language name for spoken_languages). A bare numeric id is accepted for the urn kinds.'),
  text: z.string().max(256).nullable().optional().describe('The chip label (the typeahead row\'s display_name). REQUIRED on job_titles / occupations / skills / companies / postal_codes, id or no id: LinkedIn refuses an entity chip without its label. On job_titles / skills / companies a text-only chip is a free-text search term.'),
  exclude: z.boolean().nullable().optional().describe('true → the chip is a negative filter.'),
  required: z.boolean().nullable().optional().describe('true → a must-have chip (the Recruiter UI "required" toggle); omitted → nice-to-have.'),
  scope: z.string().max(32).nullable().optional().describe('The facet\'s own axis - see the member describe for its values.'),
}).describe('One Recruiter facet chip: at least one of id / text.');

// The scope axes, one per facet family: the backend restricts each facet's
// `scope` to its own set, so each family is its own chip schema (a bare string
// would leave the agent guessing the values).
const RecruiterTimeScope = z.enum(['CURRENT', 'PAST', 'CURRENT_OR_PAST', 'PAST_NOT_CURRENT'])
  .describe("Where in the career the chip must sit; omitted = CURRENT_OR_PAST.");
const RecruiterGeoScope = z.enum(['CURRENT', 'PREFERRED_NOT_CURRENT', 'CURRENT_OR_PREFERRED'])
  .describe("'CURRENT' lives there, 'PREFERRED_NOT_CURRENT' would move there, 'CURRENT_OR_PREFERRED' either.");
const RecruiterLanguageProficiency = z.enum(['ELEMENTARY', 'LIMITED_WORKING', 'PROFESSIONAL_WORKING', 'FULL_PROFESSIONAL', 'NATIVE_OR_BILINGUAL'])
  .describe('Minimum proficiency of the spoken language.');

const RecruiterTimeScopedFacetValue = RecruiterFacetValue.extend({ scope: RecruiterTimeScope.nullable().optional() });
const RecruiterGeoScopedFacetValue = RecruiterFacetValue.extend({ scope: RecruiterGeoScope.nullable().optional() });
const RecruiterLanguageFacetValue = RecruiterFacetValue.extend({ scope: RecruiterLanguageProficiency.nullable().optional() });
// The facets with no scope axis: the backend refuses `scope` on them.
const RecruiterPlainFacetValue = RecruiterFacetValue.omit({ scope: true });

const recruiterChips = (schema: z.ZodTypeAny, desc: string) => z.array(schema).max(20).nullable().optional().describe(desc);

const RECRUITER_TIME_SCOPE = "scope: 'CURRENT' | 'PAST' | 'CURRENT_OR_PAST' (default) | 'PAST_NOT_CURRENT'";
const RecruiterYearsRange = z.object({
  min: z.number().int().min(1).max(30),
  max: z.number().int().min(1).max(30),
}).describe('Both ends inclusive, 1..30; 30 means 30+.');

const RecruiterPeopleSearchFilters = z.object({
  keywords: z.string().max(256).nullable().optional(),
  first_name: z.string().max(100).nullable().optional(),
  last_name: z.string().max(100).nullable().optional(),
  // Chip facets - [{id, text, exclude, required, scope}] values; lookup kind named per member.
  job_titles: recruiterChips(RecruiterTimeScopedFacetValue, `Job titles. Ids via lookup(type: "occupation") (urn:li:ts_title:N) or free text: [{text: "Head of Growth"}]. ${RECRUITER_TIME_SCOPE}.`),
  occupations: recruiterChips(RecruiterTimeScopedFacetValue, `Standardized titles (LinkedIn\'s title taxonomy), id REQUIRED via lookup(type: "occupation"). ${RECRUITER_TIME_SCOPE}.`),
  skills: recruiterChips(RecruiterPlainFacetValue, 'Skills. Ids via lookup(type: "skill") (urn:li:ts_skill:N) or free text.'),
  companies: recruiterChips(RecruiterTimeScopedFacetValue, `Employers, current or past. Ids via lookup(type: "company") (urn:li:ts_company:N) or free text; exclude: true is the classic "not my own company". ${RECRUITER_TIME_SCOPE}.`),
  current_companies: recruiterChips(RecruiterPlainFacetValue, 'The employer right now (the CURRENT_COMPANY facet). Ids via lookup(type: "company").'),
  locations: recruiterChips(RecruiterGeoScopedFacetValue, "Geography. Ids via lookup(type: \"geo\") (urn:li:ts_geo:N). scope: 'CURRENT' (lives there) | 'PREFERRED_NOT_CURRENT' (would move there) | 'CURRENT_OR_PREFERRED'."),
  postal_codes: recruiterChips(RecruiterPlainFacetValue, 'Postal codes. id via lookup(type: "zip") (urn:li:ts_geo:N) REQUIRED, plus its text; a text-only postal code is refused. Pair with postal_code_distance.'),
  postal_code_distance: z.number().int().min(1).max(500).nullable().optional().describe('Radius around every postal code, miles. Default 50.'),
  industries: recruiterChips(RecruiterPlainFacetValue, 'Industries. Ids via lookup(type: "industry") (urn:li:ts_industry:N).'),
  schools: recruiterChips(RecruiterPlainFacetValue, 'Schools attended. Ids via lookup(type: "school"): the row id is the school\'s urn:li:ts_organization:N, which is what this facet matches on (a ts_school id answers zero).'),
  fields_of_study: recruiterChips(RecruiterPlainFacetValue, 'Fields of study. Ids via lookup(type: "fieldOfStudy") (urn:li:ts_field_of_study:N).'),
  degrees: recruiterChips(RecruiterPlainFacetValue, 'Degrees. Ids via lookup(type: "degree") (urn:li:ts_degree:N).'),
  spoken_languages: recruiterChips(RecruiterLanguageFacetValue, "Languages the member speaks. Ids via lookup(type: \"language\") - the lowercase language name, e.g. \"danish\". scope = minimum proficiency: 'ELEMENTARY' | 'LIMITED_WORKING' | 'PROFESSIONAL_WORKING' | 'FULL_PROFESSIONAL' | 'NATIVE_OR_BILINGUAL'."),
  // Closed-enum facets - full code sets inline, NO lookup call needed.
  network: z.array(z.enum(['F', 'S', 'A', 'O'])).max(4).nullable().optional()
    .describe("Relationship: 'F' 1st, 'S' 2nd, 'A' group members, 'O' 3rd+ and everyone else."),
  seniority_levels: z.array(z.enum(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])).max(10).nullable().optional()
    .describe("Seniority: '1' Unpaid, '2' Training, '3' Entry, '4' Senior, '5' Manager, '6' Director, '7' VP, '8' CXO, '9' Partner, '10' Owner. NOT the Sales Navigator codes."),
  functions: z.array(z.enum(SN_FUNCTION_IDS)).max(26).nullable().optional().describe(`Job function: ${SN_FUNCTION_LEGEND}.`),
  company_sizes: z.array(z.enum(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'])).max(9).nullable().optional()
    .describe("Company size: 'A' Self-employed, 'B' 1-10, 'C' 11-50, 'D' 51-200, 'E' 201-500, 'F' 501-1000, 'G' 1001-5000, 'H' 5001-10000, 'I' 10001+."),
  company_types: z.array(z.enum(['P', 'C', 'D', 'N', 'G', 'S', 'O', 'E', 'A'])).max(9).nullable().optional()
    .describe("Company type: 'P' Privately Held, 'C' Public Company, 'D' Educational Institution, 'N' Non Profit, 'G' Government Agency, 'S' Partnership, 'O' Self Owned, 'E' Self Employed, 'A' College Page."),
  profile_languages: z.array(z.enum(['en', 'es', 'fr', 'pt', 'zh', 'de', 'it', 'in', 'tr', 'pl', 'nl', 'ru', 'ar', 'cs', 'sv', 'ro', 'ko', 'da', 'no', 'uk', 'ms', 'ja', '_o'])).max(23).nullable().optional()
    .describe("Profile language, ISO 639-1 ('_o' = others)."),
  recently_joined: z.array(z.enum(['1', '2', '3', '4', '5'])).max(5).nullable().optional()
    .describe("Joined LinkedIn: '1' 1 day ago, '2' 2-7 days, '3' 8-14 days, '4' 15-30 days, '5' 1-3 months ago."),
  workplace_preferences: z.array(z.enum(['O', 'R', 'H'])).max(3).nullable().optional()
    .describe("Workplace: 'O' on-site, 'R' remote, 'H' hybrid."),
  employment_types: z.array(z.enum(['F', 'P', 'C', 'I'])).max(4).nullable().optional()
    .describe("Employment type: 'F' full-time, 'P' part-time, 'C' contract, 'I' internship (the only codes LinkedIn Recruiter accepts here)."),
  us_military_background: z.boolean().nullable().optional().describe('true → members with a US military background (IS_VETERAN); false dispatches nothing.'),
  years_in_current_position: RecruiterYearsRange.nullable().optional().describe('Years in the current position, {min, max} in 1..30 (30 = 30+).'),
  years_in_current_company: RecruiterYearsRange.nullable().optional().describe('Years at the current company, {min, max} in 1..30.'),
  years_of_experience: RecruiterYearsRange.nullable().optional().describe('Total years of experience, {min, max} in 1..30.'),
}).describe(`${XOR} LinkedIn Recruiter people-search filters, the COMPLETE Recruiter facet vocabulary. At least one member must be non-empty. lookup = scrape_linkedin_recruiter_param_id_lookup; chip facets take [{id, text, exclude, required, scope}], closed enums take flat code arrays (their full sets are inline), the three year sliders take {min, max}.`);

const CompanySearchFilters = z.object({
  keywords: z.string().max(256).nullable().optional(),
  geo_ids: z.array(z.string()).max(10).nullable().optional()
    .describe('Numeric LinkedIn geo ids. scrape_linkedin_param_id_lookup(type: "location") answers in this id family, but the mapping was matched on the people search and this engine sends the ids under its own URL param, so check the first page before a long run.'),
  industry_ids: z.array(z.string()).max(10).nullable().optional()
    .describe('Numeric LinkedIn industry ids, from scrape_linkedin_param_id_lookup(type: "industry"). Same caveat as geo_ids: the mapping is verified on the people search, not on this one.'),
  company_sizes: z.array(z.enum(['1_to_10', '11_to_50', '51_to_200', '201_to_500', '501_to_1000', '1001_to_5000', '5001_to_10000', '10001_plus'])).max(8).nullable().optional().describe('Headcount ranges; the node maps each range onto the LinkedIn size-bucket id itself.'),
  network: z.array(z.enum(['1st'])).max(1).nullable().optional().describe('Companies where you have 1st-degree connections; the company search takes the first degree only.'),
  has_jobs: z.boolean().nullable().optional().describe('true → only companies hiring on LinkedIn right now; false sends nothing.'),
}).describe(`${XOR} Regular company-search filters. At least one member must be non-empty.`);

const SN_DEPARTMENT_FIELD = z.enum(SN_FUNCTION_IDS)
  .describe('Numeric SN department id - the same taxonomy as the people-search functions facet (see its legend, or lookup(type: "FUNCTION")).');

const SalesNavCompanySearchFilters = z.object({
  keywords: z.string().max(256).nullable().optional(),
  // Typeahead facets - [{id, text, exclude}] values.
  company_headquarters: snIdFacet('HQ region, by id via lookup(type: "BING_GEO"); exclude supported (e.g. exclude APAC).'),
  industries: snIdFacet('Industries, by id via lookup(type: "INDUSTRY").'),
  account_lists: snIdFacet('Your SN account lists, by id via lookup(type: "ACCOUNT_LIST") - numeric list ids or the "ALL" sentinel; exclude: true skips a list (e.g. current book of business).'),
  // Static closed-enum facets - full id sets inline, NO lookup call needed.
  company_headcounts: z.array(z.enum(['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'])).max(10).nullable().optional()
    .describe("Company size: 'B' 1-10, 'C' 11-50, 'D' 51-200, 'E' 201-500, 'F' 501-1000, 'G' 1001-5000, 'H' 5001-10000, 'I' 10001+ (account search has no 'A')."),
  num_of_followers: z.array(z.enum(['NFR1', 'NFR2', 'NFR3', 'NFR4', 'NFR5'])).max(5).nullable().optional()
    .describe('LinkedIn page followers: NFR1 1-50, NFR2 51-100, NFR3 101-1000, NFR4 1001-5000, NFR5 5001+.'),
  fortune: z.array(z.enum(['1', '2', '3', '4'])).max(4).nullable().optional()
    .describe("Fortune 500 tier: '1' Fortune 50, '2' 51-100, '3' 101-250, '4' 251-500."),
  account_activities: z.array(z.enum(['SLC', 'RFE'])).max(2).nullable().optional()
    .describe("Buying signals: 'SLC' senior-leadership changes in the last 3 months, 'RFE' funding event in the past 12 months."),
  // Range facets (ints, min ≤ max).
  annual_revenue: z.object({
    min: z.number().int().min(0).max(100000000),
    max: z.number().int().min(0).max(100000000),
    currency: z.string().regex(/^[A-Z]{3}$/).nullable().optional().describe('ISO-4217 code; default USD.'),
  }).nullable().optional().describe('Annual revenue range in MILLIONS (e.g. {min: 10, max: 100} = $10M-$100M).'),
  company_headcount_growth: z.object({
    min: z.number().int().min(-100).max(1000),
    max: z.number().int().min(-100).max(1000),
  }).nullable().optional().describe('Company-wide headcount growth range, percent (negative = shrinking).'),
  department_headcount: z.object({
    department: SN_DEPARTMENT_FIELD,
    min: z.number().int().min(0).max(1000000),
    max: z.number().int().min(0).max(1000000),
  }).nullable().optional().describe('Headcount of ONE department (e.g. department "25" Sales, {min: 20, max: 99999}).'),
  department_headcount_growth: z.object({
    department: SN_DEPARTMENT_FIELD,
    min: z.number().int().min(-100).max(1000),
    max: z.number().int().min(-100).max(1000),
  }).nullable().optional().describe('Growth of ONE department, percent - e.g. engineering team growing 10%+.'),
  // Single-chip toggles (true dispatches the chip; false dispatches nothing).
  hiring_on_linkedin: z.boolean().nullable().optional().describe('true → only accounts currently hiring on LinkedIn.'),
  first_degree_connection: z.boolean().nullable().optional().describe('true → only accounts where you have a 1st-degree connection.'),
  saved_accounts_only: z.boolean().nullable().optional().describe('true → only your saved SN accounts.'),
}).describe(`${XOR} Sales Navigator account-search filters, the COMPLETE SN vocabulary. At least one member must be non-empty (a false toggle counts as empty). lookup = scrape_linkedin_sales_nav_param_id_lookup.`);

// ═══════════════════════════════════════════════════════════════
// build-search-url: the four search vocabularies again, as BUILD input.
//
// Each object is its search's `filters` vocabulary member for member, with one
// change on the members a typeahead resolves: their values are objects, an id
// (rides as it is, the search's own id rule) or a text (typed into the search's
// own typeahead, one lookup per distinct text). The answer's `filters` is back
// in the search's exact shape. Four objects, not one `filters` plus an engine
// switch, because the vocabularies reuse member names with different shapes
// (network is degrees here, F/S/A/O on Sales Navigator, 1st alone on companies)
// and the backend validates each object by its own rules.
// ═══════════════════════════════════════════════════════════════

const BUILD_TEXT = z.string().max(100).nullable().optional()
  .describe('Human text to resolve ("Berlin", "Acme"): typed into the typeahead, which picks the option labelled exactly so, else LinkedIn\'s first.');

const buildValue = (id: z.ZodTypeAny, idNote: string) => z.object({
  id: id.nullable().optional().describe(idNote),
  text: BUILD_TEXT,
}).describe('One value: an id, or a text to resolve (at least one of the two).');

const buildFacet = (value: z.ZodTypeAny, desc: string) => z.array(value).max(10).nullable().optional().describe(desc);

const NumericBuildValue = buildValue(z.string().max(64).regex(/^\d+$/), 'A numeric id, as the search takes it; rides as it is.');
const ProfileBuildValue = buildValue(z.string().max(128).regex(/^[\w-]+$/), 'A profile id (ACoA…), as the search takes it; rides as it is.');

// A Sales Navigator chip in build input: an id, or a text to resolve. On the
// titles and the companies (the members SN matches as text) a text the
// typeahead does not know stays a free-text chip, and free_text sends one on
// purpose; on every other member a miss is a 422, because LinkedIn ignores a
// text-only chip there.
const SnBuildChip = SnFacetValue.extend({
  text: z.string().max(256).nullable().optional().describe('Text to resolve into an id plus LinkedIn\'s label; one the typeahead offers nothing for is a 422 naming the closest options.'),
}).describe('One chip: an id, or a text (at least one of the two).');

const SnFreeTextBuildChip = SnBuildChip.extend({
  text: z.string().max(256).nullable().optional().describe('Text to resolve into an id plus LinkedIn\'s label; one the typeahead offers nothing for stays a free-text chip, which SN matches on this facet.'),
  free_text: z.boolean().nullable().optional().describe('true → send the text as a free-text chip, unresolved.'),
});

const snBuildFacet = (desc: string) => z.array(SnBuildChip).max(10).nullable().optional().describe(desc);
const snFreeTextBuildFacet = (desc: string) => z.array(SnFreeTextBuildChip).max(10).nullable().optional().describe(desc);

const PeopleBuildFilters = PeopleSearchFilters.extend({
  locations: buildFacet(NumericBuildValue, 'Geography (location typeahead).'),
  industries: buildFacet(NumericBuildValue, 'Industries (industry typeahead).'),
  current_companies: buildFacet(NumericBuildValue, 'Current employer (company typeahead).'),
  past_companies: buildFacet(NumericBuildValue, 'Past employer (company typeahead).'),
  service_categories: buildFacet(NumericBuildValue, 'Service categories (service_category typeahead).'),
  connections_of: buildFacet(ProfileBuildValue, 'People connected to these members: a name resolves through the connections typeahead.'),
  followers_of: buildFacet(ProfileBuildValue, 'People following these members: a name resolves through the people typeahead.'),
}).describe('The scrape_linkedin_search_people filters. A text the typeahead offers nothing for is a 422 naming it: these members take ids only.');

const CompanyBuildFilters = CompanySearchFilters.extend({
  geo_ids: buildFacet(NumericBuildValue, 'HQ geography (location typeahead).'),
  industry_ids: buildFacet(NumericBuildValue, 'Industries (industry typeahead).'),
}).describe('The scrape_linkedin_search_companies filters. A text the typeahead offers nothing for is a 422 naming it.');

const SalesNavPeopleBuildFilters = SalesNavPeopleSearchFilters.extend({
  current_titles: snFreeTextBuildFacet('Current job titles (TITLE).'),
  past_titles: snFreeTextBuildFacet('Past job titles (TITLE).'),
  locations: snBuildFacet('Person geography (BING_GEO).'),
  company_headquarters: snBuildFacet('Current company HQ region (BING_GEO).'),
  industries: snBuildFacet('Industries (INDUSTRY).'),
  current_companies: snFreeTextBuildFacet('Current employer (COMPANY_WITH_LIST).'),
  past_companies: snFreeTextBuildFacet('Past employer (COMPANY_WITH_LIST).'),
  groups: snBuildFacet('Group membership (GROUP).'),
  schools: snBuildFacet('Schools (SCHOOL).'),
  connections_of: buildFacet(buildValue(z.string().max(64), 'A member token (ACwA…), as the search takes it.'), 'People connected to these members: a name resolves through CONNECTION_OF; a miss is a 422.'),
}).describe('The scrape_linkedin_search_sales_nav_people filters; resolution through the Sales Navigator typeahead, which needs an SN seat.');

const SalesNavCompanyBuildFilters = SalesNavCompanySearchFilters.extend({
  company_headquarters: snBuildFacet('HQ region (BING_GEO).'),
  industries: snBuildFacet('Industries (INDUSTRY).'),
  account_lists: z.array(SnFacetValue.extend({
    text: z.string().max(256).nullable().optional().describe('A list NAME: matched against the seat\'s own lists, exactly or as the one name containing it; no match is a 422.'),
  })).max(10).nullable().optional().describe('Your SN account lists, by id or by name (ACCOUNT_LIST).'),
}).describe('The scrape_linkedin_search_sales_nav_companies filters; resolution through the Sales Navigator typeahead, which needs an SN seat.');

const BuildResolvedValue = z.object({
  member: z.string().describe('The filter member the value sits in.'),
  query: z.string().describe('The text as given (trimmed).'),
  lookup_type: z.string().describe('The typeahead type it went through (location, company, TITLE, BING_GEO, ACCOUNT_LIST, ...).'),
  id: z.string().nullable().describe('The id picked; null when the typeahead offered nothing and the text rides as a Sales Navigator free-text chip.'),
  display_name: z.string().nullable().describe('LinkedIn\'s label of the picked option, also the chip text on Sales Navigator.'),
  alternatives: z.array(z.object({ id: z.string(), display_name: z.string().nullable() }).passthrough())
    .describe('The other options LinkedIn offered, best first: resend the value with one of these ids to choose another.'),
}).passthrough();

const PostSearchFilters = z.object({
  keywords: z.string().max(256).describe('REQUIRED: content search needs a query.'),
  date_posted: z.enum(['past_24h', 'past_week', 'past_month']).nullable().optional(),
  sort_by: z.enum(['relevance', 'date_posted']).nullable().optional().describe('Default relevance.'),
  content_type: z.array(z.enum(['videos', 'photos', 'jobs', 'liveVideos', 'documents'])).max(5).nullable().optional().describe('Post media/format facet; wire-ready content-type tokens.'),
  posted_by: z.array(z.enum(['following', 'me', 'first'])).max(3).nullable().optional().describe('Author-relationship facet: following / me / first (1st-degree).'),
  author_job_title: z.string().max(256).nullable().optional().describe('Author current-title keywords.'),
  from_member: z.array(z.string()).max(10).nullable().optional().describe('Posts authored by these members (facet ids/urns). This is the real author-by-member facet.'),
  from_organization: z.array(z.string()).max(10).nullable().optional().describe('Posts authored by these organizations (facet ids/urns).'),
  author_company: z.array(z.string()).max(10).nullable().optional().describe('Author-company facet ids.'),
  author_industry: z.array(z.string()).max(10).nullable().optional().describe('Author-industry facet ids.'),
  mentions_member: z.array(z.string()).max(10).nullable().optional().describe('Posts mentioning these members (facet ids/urns).'),
  mentions_organization: z.array(z.string()).max(10).nullable().optional().describe('Posts mentioning these organizations (facet ids/urns).'),
}).describe(`${XOR} Content-search filters; keywords required.`);

// Wire member names, verbatim. The pre-landing sketch called these service_ids
// and geo_ids; the node has always called them service_categories and
// locations. Both old names are `prohibited` backend-side rather than mapped:
// a filter that lands in a param the node ignores comes back as an empty result
// set, which reads like "nobody matches" instead of like a mistake.
//
// network and profile_languages landed with the node merge of 2026-08-07, on the
// SAME vocabulary as the regular people search: connection degrees, which the node
// maps onto the wire codes itself, and free ISO 639-1 codes. NOT the Sales
// Navigator vocabulary next door (F/S/O plus a closed 22-language enum): that is a
// different endpoint. The language regex is the node's own /^[a-z]{2}$/, so it
// refuses nothing the backend would have accepted.
const ServiceProviderSearchFilters = z.object({
  keywords: z.string().max(256).nullable().optional(),
  service_categories: z.array(z.string().regex(/^\d+$/)).max(10).nullable().optional()
    .describe("LinkedIn's own numeric service-category ids, from scrape_linkedin_param_id_lookup(type: \"service_category\"). The same ids the people search takes in its own service_categories member."),
  locations: z.array(z.string().regex(/^\d+$/)).max(10).nullable().optional()
    .describe('Numeric LinkedIn geo ids, from scrape_linkedin_param_id_lookup(type: "location").'),
  network: z.array(z.enum(['1st', '2nd', '3rd_plus'])).max(3).nullable().optional().describe('Relationship-degree facet; the node maps each degree onto the LinkedIn wire code (F/S/O) itself.'),
  profile_languages: z.array(z.string().regex(/^[a-z]{2}$/)).max(10).nullable().optional()
    .describe('ISO 639-1 language codes.'),
}).describe(`${XOR} Service-provider marketplace filters. At least one member must be non-empty. Anything these five cannot express is reachable by pasting the UI URL into this tool's own url field instead.`);

// The first filters vocabulary on this surface with a MANDATORY member: the node
// refuses a jobs filter object that carries no `keywords`, so the usual "at
// least one non-empty member" rule is not enough to keep a call valid here.
//
// experience_level and employment_type are closed vocabularies rather than wire
// values. LinkedIn stopped addressing those two axes by a filter of their own
// and now encodes them as opaque numeric attributes of one segment parameter,
// so the node exposes readable names and does the mapping while it composes the
// URL. A numeric id sent from here is refused by the node validator, and would
// map to nothing even if it got through.
//
// remote is the third attribute of that same segment mechanism, which is why it
// is a boolean and not a workplace enum: only the remote attribute id appears in
// the node's captures, so hybrid and on-site have no id to send. The parser
// still LABELS every row with its workplace_type, so the axis reads in full and
// writes one third.
const JobSearchFilters = z.object({
  keywords: z.string().max(256).describe('REQUIRED: this engine has no wire form without a query, so a filter object carrying only geo_id or only a company is refused rather than run wide.'),
  geo_id: z.string().regex(/^\d+$/).nullable().optional()
    .describe('ONE numeric LinkedIn geo id, from scrape_linkedin_param_id_lookup(type: "job_location"). Resolve it with THAT type: the ids type "location" answers feed the people search\'s locations member and are a different family, so the two must not be crossed. One location per search; a second one, or a radius around it, needs the url half of this tool.'),
  time_posted: z.enum(['past_24h', 'past_week', 'past_month']).nullable().optional()
    .describe('Keep only postings listed inside this window; the node maps it onto LinkedIn\'s own recency value.'),
  company_ids: z.array(z.string().regex(/^\d+$/)).max(10).nullable().optional()
    .describe('LinkedIn\'s own numeric company ids, hiring company. scrape_linkedin_param_id_lookup(type: "company") answers in what looks like the same numeric org-id space, which is our reading of the wire rather than a mapping verified on this engine. A vanity slug is refused here, because the node would accept it and quietly match nothing.'),
  easy_apply: z.boolean().nullable().optional()
    .describe('true keeps only postings with LinkedIn\'s one-click Easy Apply. false and omitted are the same thing: the filter is simply not sent.'),
  remote: z.boolean().nullable().optional()
    .describe('true keeps only REMOTE postings. Hybrid and on-site cannot be asked for: LinkedIn encodes all three as attributes of one workplace facet and only the remote attribute id is known from real traffic, so the other two would be a guess. Rows still come back labelled with workplace_type, so you can read the whole axis; to FILTER on hybrid or on-site, set it in the LinkedIn UI and paste the URL into this tool\'s url field.'),
  experience_level: z.array(z.enum(['entry', 'senior', 'manager', 'director', 'executive'])).max(5).nullable().optional()
    .describe('Seniority the posting asks for, in LinkedIn\'s own dropdown order. Send these readable names: the node maps each onto LinkedIn\'s opaque attribute id itself, and a numeric id is refused.'),
  employment_type: z.array(z.enum(['part_time', 'contract', 'internship', 'full_time', 'volunteer'])).max(5).nullable().optional()
    .describe('Engagement type, in LinkedIn\'s own dropdown order. Readable names only, mapped node-side like experience_level.'),
  early_applicant: z.boolean().nullable().optional()
    .describe('true keeps postings LinkedIn tags "Be an early applicant" (few applications so far). UNPROVEN: the wire parameter behind this one toggle was reasoned out by symmetry with easy_apply and in_your_network, which were both read off captured traffic, and no live run has confirmed it yet. If a page comes back looking unfiltered on this axis, that is the likely cause.'),
  in_your_network: z.boolean().nullable().optional()
    .describe('true keeps only postings at companies where someone in your network works.'),
}).describe(`${XOR} LinkedIn jobs-search filters. keywords is REQUIRED; everything else is optional, and a false boolean is the same as an absent one. Anything this vocabulary cannot express (hybrid or on-site work, more than one location, a radius around one, verified-jobs, and the other facet segments LinkedIn ships) is reachable by pasting the UI URL into the url field instead.`);

// The narrowest filter object on this surface, and deliberately so. The node's
// events handler validates exactly three things (browser_sid, page, keywords)
// and its URL builder writes exactly two query parameters, keywords verbatim
// plus a fixed origin marker, before delegating to the by-url core. There is no
// location facet, no date range, no event type and no organizer axis to mirror.
//
// 🛑 Do not grow this object ahead of the node. A member we accept and the node
// ignores does not fail: it composes a URL LinkedIn does not understand and the
// page comes back with nothing on it, which an agent reads as "no events match"
// rather than as a mistake. That is the one failure mode this whole surface is
// written against.
//
// Nothing here resolves through a typeahead either. The flagship lookup answers
// ids for people-search facets, the products search and the jobs location box;
// this engine takes none of them, so a lookup call before this one is a paid
// detour for an id that fits nowhere.
const EventSearchFilters = z.object({
  keywords: z.string().max(256).describe('REQUIRED, and the WHOLE vocabulary: the events search has no wire form without a query and no second axis to combine with it. Passed to LinkedIn verbatim.'),
// 🛑 .strict(). Zod's default is to STRIP an unknown key, and the facade parses
// before it dispatches, so a caller sending `location` would have it silently
// removed and read the resulting worldwide page as a filtered one. The backend
// refuses unknown members outright (LinkedinScrapingSearchEventsRequest::after(),
// with a message pointing at the url half); stripping here made that guard
// unreachable from MCP. With one legal member the odds of a caller inventing a
// second are high, which is what buys the strictness.
//
// ⚠️ This comment used to say "only this object and the groups one below". That
// stopped being true as the closed-vocabulary verticals landed: courses,
// products and schools are `.strict()` too, so five of the twelve filter objects
// are. The other seven still STRIP, and that list is not just the wide people /
// company / Sales Navigator ones: `JobSearchFilters` closes without `.strict()`
// as well, so an invented jobs facet vanishes silently at the edge and only the
// backend refuses it.
}).strict().describe(`${XOR} LinkedIn events-search filters. keywords is the only member there is, because it is the only one the engine accepts, and any other key is REFUSED rather than ignored. Every facet the LinkedIn events screen itself offers is reachable ONLY by building the search in that UI and pasting the URL into the url field.`);

// The groups vocabulary, and it is the events one again: the node's groups
// handler validates browser_sid, page and keywords, and its URL builder writes
// keywords verbatim plus a fixed origin marker before delegating to the by-url
// core. There is no location, no size band, no industry and no privacy facet to
// mirror, so this object is .strict() for the same reason its neighbour is: one
// legal member makes an invented second one likely, and a silently stripped
// filter reads as "nothing narrower matched" instead of as a mistake.
const GroupSearchFilters = z.object({
  keywords: z.string().max(256).describe('REQUIRED, and the WHOLE vocabulary: the groups search has no wire form without a query and no second axis to combine with it. Passed to LinkedIn verbatim.'),
}).strict().describe(`${XOR} LinkedIn groups-search filters. keywords is the only member there is, and any other key is REFUSED rather than ignored. Anything else the groups screen offers is reachable only by building the search in the LinkedIn UI and pasting the URL into the url field.`);

// The courses vocabulary (LinkedIn LEARNING), and the first one on this surface
// with a required keyword AND two closed enums beside it. The node's handler
// validates browser_sid, page, keywords, difficulty[] and time_to_complete[],
// the last two with .isIn() against the two arrays below, then composes
// /search/results/learning/?keywords=…&origin=FACETED_SEARCH and delegates to
// the by-url core.
//
// 🛑 WE SEND THE SNAKE_CASE NAMES AND TRANSLATE NOTHING. The node owns the two
// lookup tables (beginner -> "Beginner", under_10_mins -> "< 10 mins",
// 3_plus_hours -> "3+ hours") and writes the LinkedIn labels as JSON arrays into
// difficultyLevel / timeToComplete. Mapping here as well would map twice: the
// node's .isIn() refuses a LinkedIn label outright, and a label that slipped
// past would resolve to undefined and poison the parameter, which LinkedIn
// answers with an UNFILTERED page rather than an error. Same trap the jobs
// f_SAL vocabularies carry.
//
// .strict(), like events and groups above, and here the risk is sharper than on
// either: the learning screen DOES ship software and subject facets, this
// vocabulary has no member for them, and a caller who reads that sentence is one
// step away from inventing filters.software. Stripped silently it would run a
// search filtered on neither and read as "these are the courses that match".
const CourseSearchFilters = z.object({
  keywords: z.string().max(256).describe('REQUIRED: this engine has no wire form without a query, so a filter object carrying only a difficulty or only a length band is refused rather than run wide.'),
  difficulty: z.array(z.enum(['beginner', 'intermediate', 'advanced'])).max(3).nullable().optional()
    .describe('Course level, LinkedIn Learning\'s own three. Send these readable names: the node maps each onto LinkedIn\'s own label ("Beginner") while it composes the URL, so a label sent from here is refused by its validator.'),
  time_to_complete: z.array(z.enum(['under_10_mins', '10_to_30_mins', '30_to_60_mins', '1_to_2_hours', '2_to_3_hours', '3_plus_hours'])).max(6).nullable().optional()
    .describe('Course-length bands, in LinkedIn\'s own dropdown order. Readable names only, mapped node-side exactly like difficulty ("< 10 mins", "3+ hours"); the bands are what the UI offers, so an arbitrary minute range cannot be asked for.'),
}).strict().describe(`${XOR} LinkedIn LEARNING course-search filters. keywords is REQUIRED; difficulty and time_to_complete are closed vocabularies whose values the NODE translates into LinkedIn's own labels, so send the names spelled here and never a LinkedIn label. Any other key is REFUSED rather than ignored, which matters because the learning screen also ships software and subject facets this vocabulary does not carry: those are reachable only by building the search in the LinkedIn UI and pasting the URL into the url field.`);

// The products filter object. Two closed-shape id arrays and a one-way toggle,
// and the ids come from TWO DIFFERENT SPACES: product_category from
// param-id-lookup (type=product_category), product_company from the ordinary
// organization id space. Nothing on the path reconciles them, so a swap answers
// with an empty page rather than an error - which is why both describes name
// their source explicitly.
//
// ⚠️ `.min(1)` is load-bearing and unique to this vertical: the node validates
// `isArray({ min: 1 })`, not the bare `isArray()` the courses arrays get, so an
// empty array here is a node-side validation_failed rather than a no-op. The
// backend drops an empty one before dispatch; this refuses it at the edge so the
// caller learns instead of silently having their filter ignored.
//
// .strict(), like events, groups and courses above: a stripped unknown member
// would run a search filtered on the members that survived and read as a
// filtered result.
const ProductSearchFilters = z.object({
  keywords: z.string().max(256).describe('REQUIRED: this engine has no wire form without a query, so a filter object carrying only a category or only the free-version toggle is refused rather than run wide.'),
  free_version: z.boolean().nullable().optional()
    .describe('ONE-WAY toggle. true narrows to products offering a free version; false is identical to omitting it, because the node writes the facet only when the value is truthy. There is no way to ask for products WITHOUT a free version on this wire.'),
  product_category: z.array(z.string().regex(/^\d+$/)).min(1).max(10).nullable().optional()
    .describe('LinkedIn product-category ids, digit strings. Resolve them with param-id-lookup type=product_category, which is this filter\'s only source; this search is that lookup type\'s first consumer. Not interchangeable with product_company.'),
  product_company: z.array(z.string().regex(/^\d+$/)).min(1).max(10).nullable().optional()
    .describe('Vendor organization ids, digit strings. NOT a param-id-lookup type of its own: resolve them with type=company, whose ids this filter accepts (verified live: type=company "Salesforce" gives 3185, and that id narrows a crm search from 1600 results to 3, all published by Salesforce). A category id used here matches nothing and returns an ordinary empty page.'),
}).strict().describe(`${XOR} LinkedIn product-search filters. keywords is REQUIRED; free_version is a one-way toggle; product_category and product_company are arrays of digit-string ids from two DIFFERENT id spaces, and nothing validates one against the other, so a category id in the company slot returns an ordinary empty page. Any other key is REFUSED rather than ignored.`);

// The schools filter object. ONE member, the events shape rather than the
// products one: the node validator is browser_sid + page + keywords and its
// builder writes that keyword plus a fixed origin=SWITCH_SEARCH_VERTICAL. No
// location, no size, no degree type, and the capture carries nothing else.
//
// 🛑 .strict(), and here the risk is the sharpest on the whole surface. Zod
// strips an unknown key by default and the facade parses before it dispatches,
// so `location` would vanish silently and a worldwide page would read as a
// filtered one. On this vertical a caller has TWO obvious inventions rather than
// one: the screen's own chips (location, size), and `school_id`, because
// param-id-lookup has a `school` type that returns real school ids and this is
// the school search. Neither exists here.
const SchoolSearchFilters = z.object({
  keywords: z.string().max(256).describe('REQUIRED, and the WHOLE vocabulary: the schools search has no wire form without a query and no second axis to combine with it. Passed to LinkedIn verbatim.'),
}).strict().describe(`${XOR} LinkedIn school-search filters. keywords is the ONLY member the node reads, so any other key is REFUSED rather than ignored. In particular there is NO school-id member: the ids param_id_lookup returns for type=school fit no filter on this engine and reach LinkedIn only inside a pasted people-search URL. Every facet the schools screen offers beyond the keyword box is reachable only by building the search in the LinkedIn UI and pasting that URL into the url field.`);

// One person by any identifier (2026-11-12): the five identity keys, at least
// one, several when they name one member. The backend finds the key the wire takes.
const ProfileTarget = z.object({
  ln_id: z.string().max(128).nullable().optional().describe('Regular-profile URN (ACoAA…). A URN of another surface in this key is filed by what it is.'),
  sn_id: z.string().max(128).nullable().optional().describe('Sales Navigator URN (ACwAA…).'),
  recruiter_id: z.string().max(128).nullable().optional().describe('Recruiter (talent) id (AEMAA…): names the member it decodes to.'),
  ln_member_id: z.string().max(64).nullable().optional().describe('The member number: the digits, or urn:li:member:<n>.'),
  nickname: z.string().max(2048).nullable().optional().describe('Vanity slug, or any profile link or id: read by its shape.'),
}).describe('Target profile, by any identifier: at least one of ln_id / sn_id / recruiter_id / ln_member_id / nickname. The key the wire takes is found for you (data_request.target_resolved_via says how: "ledger", "corpus", or "browser" for ONE extra LinkedIn request).');

// One company in any form, in either key (2026-11-12): the wires of these tools
// take the numeric id, and the backend finds it for a link or a slug.
const CompanyTarget = z.object({
  company_url: z.string().max(2048).nullable().optional().describe('The company page link or its slug (any spelling of the numeric id is read too).'),
  company_ln_id: z.string().max(2048).nullable().optional().describe('The numeric LinkedIn company id: the digits, a company urn or a /company/<id>/ link.'),
}).describe('Target company: exactly one of company_url / company_ln_id. For a link or a slug the numeric id is found for you, free when your team or the corpus knows the page, else by ONE extra LinkedIn request (data_request.target_resolved_via: "browser").');

// The nine dropdowns of the flagship (non Sales Navigator) search, node
// `typehead-linkedin` `type` values passed through verbatim. The pre-landing
// sketch guessed a different vocabulary (geo / past_company / title / service);
// the shipped verb decides, so the names are the node's and the two axes with no
// dropdown behind them (past_company, title) are gone rather than faked. A type
// LinkedIn does not know would come back as an empty list, which reads as
// "nobody matches" instead of as a mistake.
//
// Not every type has a filters member to feed: school ids fit no filter here
// (school is free text on this engine), and school is now the ONLY one left in
// that state. It stays in the enum because it is a real dropdown a caller may be
// reading off a URL, and the describe says so. job_location left that list on
// 2026-08-08 with the jobs search, and product_category left it on 2026-08-09
// with scrape_linkedin_search_products, which is the only consumer of its ids -
// this comment claimed the opposite for two days while the lookup was already
// returning real category ids.
const LookupType = z.enum([
  'people', 'connections', 'location', 'company', 'school',
  'industry', 'service_category', 'product_category', 'job_location',
])
  .describe('Which dropdown to type into. Where each id lands in the search_people filters: people → followers_of, connections → connections_of, location → locations, company → current_companies, industry → industries, service_category → service_categories. search_service_providers takes the same location and service_category ids; search_companies takes location as geo_ids and industry as industry_ids (matched on the people search, not yet verified there). job_location is the JOBS search box and its ids feed the search_jobs geo_id member ONLY: a different family from the location ids above, so do not cross the two. product_category feeds the search_products product_category member, and ONLY that one: its sibling product_company takes ordinary organization ids, which this endpoint does not resolve under that name (use type=company). school is the one type with no filter member on this surface.');

const SalesNavTypeaheadType = z.enum([
  'COMPANY_WITH_LIST', 'BING_GEO', 'INDUSTRY', 'TITLE', 'GROUP', 'SCHOOL', 'CONNECTION_OF',
  'COMPANY_SIZE', 'FUNCTION', 'SENIORITY_V2', 'RELATIONSHIP', 'COMPANY_TYPE', 'TENURE', 'PROFILE_LANGUAGE',
  'PERSONA', 'ACCOUNT_LIST', 'LEAD_LIST', 'LEAD_INTERACTIONS', 'SAVED_LEADS_AND_ACCOUNTS',
]).describe('The Sales Navigator facet kind to resolve (node salesApiFacetTypeahead `type`, passed through verbatim). The first seven are text facets that resolve `query`; the rest return their fixed / account-scoped list and ignore it.');

// ═══════════════════════════════════════════════════════════════
// Output schemas: preview item projections are tightened to their
// documented field sets (research §Transient preview objects, confirmed
// against the backend preview mappers); every item keeps .passthrough()
// for forward-compat. The embedded journal row is another entity's Domain
// (data_requests), so it is left passthrough here, not restated.
// ═══════════════════════════════════════════════════════════════

const RecruiterTypeaheadType = z.enum([
  'occupation', 'skill', 'company', 'geo', 'zip', 'industry', 'school', 'fieldOfStudy', 'degree', 'language', 'group',
]).describe('The Recruiter search-filter typeahead kind (node talentTypeaheads `q`, passed through verbatim). Every kind is a text facet, so `query` is required. Where each id lands in the search_recruiter_people filters: occupation → job_titles / occupations, skill → skills, company → companies / current_companies, geo → locations, zip → postal_codes, industry → industries, school → schools (the row id is the school\'s organization urn, what the facet matches on), fieldOfStudy → fields_of_study, degree → degrees, language → spoken_languages (the id is the lowercase language name), group → no search member yet. Pass the row\'s display_name as the chip text on job_titles / occupations / skills / companies / postal_codes. The closed enums of the search (seniority, function, company size, …) have no typeahead: their code sets are inline in the filters.');

const DataRequestJournalRow = z.object({}).passthrough()
  .describe('The kind="scrape" DataRequest journal row for this call (terminal completed), embedded as result.data_request; served_from_cache always false. A receipt: its result_ref is null here, the page is result.rows next to it; get_data_request by sid reads the stored payload back. Full DataRequestDomain shape owned by ./data_requests.md, so it is left passthrough here.');

const PageNumberPaging = z.object({
  page: z.number().int(),
  page_size: z.number().int(),
  has_more: z.boolean(),
  total: z.number().int().nullable(),
}).passthrough().describe('Page-numbered paging: re-call with page + 1 while has_more.');

// Six engines on this surface carry a result count on the wire, jobs, events,
// groups, courses, products and schools, so their paging block can fill `total` where every other
// page-numbered engine leaves it null. The number is the count line the page
// prints above its results ("About 5,900 results", "Info zu 5.900 Ergebnissen"),
// read in the page's own number format on any interface language (node
// 2026-11-30); a count with a plus ("1,000+ results") is a floor and comes back
// null, and on jobs so does one the pager shows to be a floor. It is a figure to
// show a user, never a loop bound.
const CountedPageNumberPaging = PageNumberPaging
  .describe('Page-numbered paging: re-call with page + 1 while has_more. total carries LinkedIn\'s own result count when the page printed one, best effort and null otherwise, so drive the loop from has_more.');

const CursorPaging = z.object({
  page_size: z.number().int(),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
  total: z.number().int().nullable(),
}).passthrough().describe('Cursor paging: feed next_cursor back verbatim; null = terminal page.');

// `is_tracked` / `linkedin_tracked_post_sid` were REMOVED 2026-08-18, the same
// phantom-field cleanup as the `is_stored` pair on the previews below: they
// annotated the reply with the caller's tracked-post row, that entity left this
// service with the content trio, and the backend had been hard-coding them
// `false` / `null` ever since. A published field with exactly one possible value
// only invites a caller to branch on it. Watching one post is an auto-scrape now.
const ResolvedPost = z.object({
  post_ln_id: z.string(),
}).passthrough().describe('The resolved post target the getter ran against.');

// Projection field set per research §Transient preview objects (LinkedinPersonPreview)
// + backend LinkedinPersonPreviewMapper: every key is always emitted (null when the
// search wire does not expose it), so fields are .nullable() but never .optional().
// Coverage per engine: the regular people search fills headline, location and
// connection_degree from the search card since 2026-09-16 (the node read the
// identity only before that, the MCP audit report item 3); position and
// company_name are structured facts the Sales Navigator (since 2026-10-16) and
// Recruiter engines carry and the regular card does not print.
const LinkedinPersonPreview = z.object({
  ln_member_id: z.string().nullable().describe('Canonical member id (decoded in-process).'),
  ln_id: z.string().nullable(),
  sn_id: z.string().nullable(),
  nickname: z.string().nullable(),
  full_name: z.string().nullable(),
  headline: z.string().nullable().describe('The card\'s headline line on the regular and Recruiter engines; null on the Sales Navigator people search, which carries position and company_name instead.'),
  position: z.string().nullable().describe('Sales Navigator (the title of the current position) and Recruiter engines; the regular card prints no structured position (read the headline).'),
  company_name: z.string().nullable().describe('Sales Navigator (the current position\'s company) and Recruiter engines; the regular card prints no structured company (read the headline).'),
  location: z.string().nullable().describe('The card\'s location line on the regular and Recruiter engines; the member\'s region on Sales Navigator.'),
  avatar_url: z.string().nullable().describe('Best effort on the regular engines (a DOM lookup, null when the card image had not rendered).'),
  connection_degree: z.string().nullable().describe('The degree: 1st, 2nd, 3rd or 3rd+ on the regular engines, in LinkedIn\'s English spelling on any interface language, read off the badge\'s digit and short ordinal mark (a German card\'s "3.+" reads 3rd+; English and German verified, and a badge written another way reads null); 1st, 2nd, 3rd or out_of_network on Sales Navigator (its 3rd covers the 3rd degree and beyond) and Recruiter.'),
}).passthrough();

// The Sales Navigator lead: the common set, filled from the search page's own
// decorated answer (node 2026-10-16; identity and picture only before that),
// and the Sales Navigator facts after it. Degree, pending_invitation and the
// relationship badges are relative to the account that ran the search, the one
// data_request.linkedin_account_sid names.
const LinkedinSalesNavPersonPreview = LinkedinPersonPreview.extend({
  first_name: z.string().nullable(),
  last_name: z.string().nullable().describe('As LinkedIn shows it: an initial ("K.") for some members, by their choice or out of network.'),
  company_ln_id: z.string().nullable().describe('The numeric id of the current company, the one every company tool and /company/N/ take; null when the position names a company without a LinkedIn page.'),
  company_industry: z.string().nullable(),
  about: z.string().nullable().describe('The profile\'s About text, whole.'),
  months_in_position: z.number().int().nullable().describe('Time in the current position, in months.'),
  months_at_company: z.number().int().nullable().describe('Time at the current company, in months.'),
  seniority: z.string().nullable().describe('The first seniority Sales Navigator assigns ("Vice President", "CXO", "Director").'),
  premium: z.boolean().nullable().describe('The member holds a LinkedIn Premium subscription.'),
  pending_invitation: z.boolean().nullable().describe('The executor has a connection invitation out to this member.'),
  spotlights: z.array(z.string()).describe('Sales Navigator\'s badges on the lead, lowercased: recently_hired, recently_promoted, posted_on_linkedin (in the last 30 days), follows_your_company, second_degree_connection (a mutual connection with the executor). Empty when none.'),
  sales_navigator_url: z.string().nullable().describe('The lead\'s page in Sales Navigator.'),
  profile_url: z.string().nullable().describe('The member\'s LinkedIn profile, addressed by the sn id (/in/ACwAA…), which LinkedIn resolves to their own page.'),
}).passthrough();

// The Sales Navigator people search is the one page-numbered people engine
// whose wire counts: `total` is LinkedIn's own result count, an estimate on a
// large search ("8M+" on the page), and `has_more` ends the walk at the last
// page of a small one instead of one empty page later.
const SalesNavPageNumberPaging = PageNumberPaging
  .describe('Page-numbered paging: re-call with page + 1 while has_more. total is LinkedIn\'s own count of the search, exact on a small search and an estimate on a large one; Sales Navigator serves 100 pages of 25 at most whatever it says.');

// The services screen answers with the SAME card shape as the people search,
// so a provider preview IS a person preview. It used to be declared with
// `services`, `rating` and `reviews_count` on top; none of those are on the
// wire, and promising them made the tool describe data it could never return.
const LinkedinServiceProviderPreview = LinkedinPersonPreview;

// Coverage per engine: the regular company search fills industry, followers (the
// card's "4K followers" line as a number, LinkedIn's own rounding) and location
// since 2026-09-16; employees_size and tagline come from the Sales Navigator
// account search only; website is on no search wire.
const LinkedinCompanyPreview = z.object({
  company_ln_id: z.string().nullable(),
  nickname: z.string().nullable().describe('Vanity slug; regular and similar-companies engines only (Sales Navigator: null, resolve via get-company-public-identifier).'),
  name: z.string().nullable(),
  industry: z.string().nullable(),
  employees_size: z.string().nullable().describe('Sales Navigator size bucket ("11-50"); null on the regular engine.'),
  followers: z.number().int().nullable().describe('Regular and similar-companies engines; the regular card\'s rounded "4K followers" reads 4000.'),
  location: z.string().nullable().describe('Regular engine: the card\'s location line; many cards print none.'),
  tagline: z.string().nullable().describe('Sales Navigator only.'),
  logo_url: z.string().nullable(),
  website: z.string().nullable().describe('On no search wire; always null.'),
}).passthrough();

// The THIRD row kind on this surface, and the reason the jobs search could not
// reuse either projector above. A posting is not a person and not a company: no
// member id, no vanity slug, no company urn. job_ln_id is its only stable
// identity (the wire calls it job_id; our surface spells every LinkedIn-side id
// *_ln_id, like post_ln_id and company_ln_id above), and job_url is built from
// that id rather than read off the page, so it carries no tracking parameters.
//
// Every field is read off the card's structure rather than its English words
// (node 2026-11-30), so rows and fields come back on any LinkedIn UI language.
// The results page is opened in English (`_l=en_US`, node 2026-12-01), so the
// texts come back in English on every account; a page LinkedIn still serves in
// another language reads as it writes them ("Vor 4 Tagen veröffentlicht").
// workplace_type is mapped onto its three values through the page's own
// "Workplace type" filter labels.
const LinkedinJobPreview = z.object({
  job_ln_id: z.string().describe('LinkedIn\'s numeric posting id, the only stable identity a job row carries. A card whose id cannot be read is dropped rather than returned half-formed.'),
  job_url: z.string().describe('https://www.linkedin.com/jobs/view/{job_ln_id}/ , composed from the id, so it is stable and free of tracking parameters.'),
  title: z.string().describe('Posting title. A card whose title cannot be read is dropped, so this is never null.'),
  company_name: z.string().nullable(),
  company_logo_url: z.string().nullable().describe('Best effort: a card renders several images and the employer logo is picked as the most frequently repeated one.'),
  location: z.string().nullable().describe('The card\'s location line VERBATIM, workplace parenthetical included ("Yerevan, Armenia (Hybrid)"). null whenever the card shows no parenthetical, even when a city is plainly on screen.'),
  workplace_type: z.enum(['On-site', 'Remote', 'Hybrid']).nullable().describe('Read out of the same parenthetical as location, so the two are null together and consistent together.'),
  listed_date_text: z.string().nullable().describe('Posting age the way LinkedIn writes it ("Posted 3 hours ago", "Posted 1 month ago"). Free text, not a timestamp.'),
  salary_text: z.string().nullable().describe('Compensation as printed on the card ("$18K/yr - $25K/yr"): currency, range and period all live inside the one string, nothing is broken out. Best effort.'),
  easy_apply: z.boolean().describe('The posting takes LinkedIn\'s one-click Easy Apply.'),
  is_early_applicant: z.boolean().describe('The card carries LinkedIn\'s "Be an early applicant" hint.'),
  is_verified: z.boolean().describe('LinkedIn marks this as a verified job.'),
  social_proof_text: z.string().nullable().describe('The card\'s connection or alumni line ("1 connection works here", "93 school alumni work here"). Both kinds land here undifferentiated. Best effort.'),
  position: z.number().int().nullable().describe('The card\'s slot on THIS page, 0 based and page local. It is not a rank across pages, so do not use it as a cross-page ordinal. The parser always fills it, so null here means the key was missing from the wire row, not that the card had no slot.'),
}).passthrough();

// The FOURTH row kind on this surface. An event is not a person, not a company
// and not a job posting: it carries its own numeric id, its own /events/ URL and
// a card whose every visible line is free text. event_ln_id is its only stable
// identity (the wire calls it event_id; our surface spells every LinkedIn-side
// id *_ln_id, like job_ln_id and company_ln_id above), and event_url is composed
// from that id rather than read off the page, so it carries no tracking params.
//
// Nullability here is established from the node parser
// (linkedinApiSdk/src/events/eventsSearchParser.ts), not from its result type
// declaration. The parser DROPS a card whose id or whose title it cannot read,
// so those two plus the composed URL are the only fields that are never null;
// every other field is a best-effort read of a rendered card and comes back null
// when the marker it looks for is not on screen. Same discipline as the jobs
// search, where the fix for a missing required field was to drop the row rather
// than emit a null into a non-nullable output field.
//
// The parser never throws: it splits the card by font role and by the card's
// layout rather than English words (node 2026-11-30), so rows and fields come
// back on any interface language. Two reads need the English page: organizer (the
// "By <name>" label) and the zero state "Be the first attendee", which reads
// attendee_count 0. The plugin opens the results page with `_l=en_US` (node
// 2026-12-01), so both fill on every account, and only a page LinkedIn still
// serves in another language leaves them null. On a LinkedIn shape
// drift, or when the rehydration global does not appear inside the plugin's 10 s
// wait, it answers zero rows with status success, the same shape as a genuine
// end of feed.
const LinkedinEventPreview = z.object({
  event_ln_id: z.string().describe('LinkedIn\'s numeric event id (the wire\'s event_id), the only stable identity an event row carries. A card whose id cannot be read is dropped rather than returned half-formed, and a repeat of an id already seen on this page is dropped too.'),
  event_url: z.string().describe('https://www.linkedin.com/events/{event_ln_id}/ , composed from the id, so it is stable and free of tracking parameters.'),
  title: z.string().describe('Event title. A card whose title cannot be read is dropped, so this is never null.'),
  date_text: z.string().nullable().describe('The date line as LinkedIn printed it ("Wed, Sep 16 - Fri, Sep 18", "Wed, Jul 29, 11:00 AM", "Jul 29, 2026"). Free text in the viewing account\'s own timezone, not a timestamp, and start and end are not split out.'),
  location_text: z.string().nullable().describe('Where it happens, as printed: "Online", "In person", "Hybrid" or a venue. When the card packs location and organizer into one bulleted line, this holds the left half only.'),
  organizer: z.string().nullable().describe('The "By <name>" half of that same line, prefix stripped. null whenever the card printed no bullet, which is the common case, so null here means the card did not name an organizer rather than that the event has none. Read off the English label: the page is opened in English (node 2026-12-01), so it fills on every account, and only a page LinkedIn still serves in another language, where the label stays glued to the name, reads null.'),
  description: z.string().nullable().describe('The card\'s blurb: the longest small-print line that is not the attendee counter. LinkedIn truncates it on the card, so it is a snippet, not the event description.'),
  attendee_count: z.number().int().nullable().describe('Attendees, parsed out of attendees_text. 0 is a REAL value and means the card said "Be the first attendee", read on the English page the search opens (node 2026-12-01), so on every account (only a page LinkedIn still serves in another language keeps its zero state in attendees_text and reads null here); null means no number was read. Do not conflate the two. A compact counter is rounded on the way in ("2.3K attendees" becomes 2300), so a large number is an approximation.'),
  attendees_text: z.string().nullable().describe('The counter exactly as printed ("4 attendees", "2.3K attendees", "Be the first attendee"). Read this whenever the rounding in attendee_count would matter.'),
  thumbnail_url: z.string().nullable().describe('Event cover image, widest rendition available. Best effort: a card renders several images and the most repeated asset is taken as the cover.'),
  position: z.number().int().nullable().describe('The card\'s slot on THIS page, 0 based and page local, so it is not a rank across pages. Numbering happens before duplicate ids are dropped, which can leave gaps. The parser always fills it, so null means the key was missing from the wire row.'),
}).passthrough();

// The FIFTH row kind, and the reason groups could not reuse any projector above.
// A group is not a person, not a company, not a job posting and not an event: no
// member id, no vanity slug, no company urn. group_ln_id is its only stable
// identity (the wire calls it group_id, lifted out of urn:li:group:{id} or a
// /groups/{id} link; our surface spells every LinkedIn-side id *_ln_id), and
// group_url is composed from that id rather than read off the page.
//
// The node parser reads the group NAME off the card's title line and the member
// counter off the line that opens the members row, by their place in the card
// rather than English copy (node 2026-11-30), so rows and fields come back on any
// interface language. A card whose name it cannot read is DROPPED. privacy alone
// is still read off English copy ("Public Group" / "Private Group"); the plugin
// opens the results page with `_l=en_US` (node 2026-12-01), so it fills on every
// account and is null only on a page LinkedIn still serves in another language.
//
// There is NO commercial_use_limit_hit on this vertical: the wire carries no
// wasStrike (the groups screen has no people-search paywall upsell), so the
// field would be structurally always false and would advertise a detector that
// does not exist. Same call as jobs and events.
const LinkedinGroupPreview = z.object({
  group_ln_id: z.string().describe('LinkedIn\'s numeric group id, the only stable identity a group row carries. A card whose id cannot be read is dropped rather than returned half-formed, and a repeat of an id already seen on this page is dropped too.'),
  group_url: z.string().describe('https://www.linkedin.com/groups/{group_ln_id}/ , composed from the id, so it is stable and free of tracking parameters.'),
  name: z.string().describe('Group name. A card whose name cannot be read is dropped, so this is never null.'),
  // Deliberately a string and not a z.enum: the backend mapper passes the wire
  // label straight through (no PHP enum backs it), so a closed Zod enum here
  // would promise a guarantee nothing enforces.
  privacy: z.string().nullable().describe('"Public" or "Private", LinkedIn\'s own casing, read from the card\'s "Public Group" / "Private Group" label. The page is opened in English (node 2026-12-01), so it fills on every account; on a page LinkedIn still serves in another language it goes null rather than guessing.'),
  member_count: z.number().int().nullable().describe('Members, parsed out of members_text. 0 is a REAL value; null means no counter was read at all. Do not conflate the two, and do not test for falsiness.'),
  members_text: z.string().nullable().describe('The counter exactly as LinkedIn printed it ("1,204 members").'),
  description: z.string().nullable().describe('Best-effort blurb: the card\'s text after the members row, in order as printed, on any interface language. Only an English card with no members row falls back to joining its human-looking strings, which can pick up unrelated card copy, so do not hang hard product logic on it.'),
  logo_url: z.string().nullable().describe('Group logo, widest rendition available. Best effort: the card renders several images and the most repeated asset is taken as the logo, so cross-card bleed is possible.'),
  position: z.number().int().nullable().describe('The card\'s slot on THIS page, 0 based and page local, so it is not a rank across pages. Numbering happens before duplicate ids are dropped, which can leave gaps. The parser always fills it, so null means the key was missing from the wire row.'),
}).passthrough();

// The SIXTH row kind. A LinkedIn Learning course is not a person, not a company,
// not a job posting, not an event and not a group: it has no numeric id at all,
// only a SLUG, which is why the identity field here is course_slug and not a
// *_ln_id like every neighbour above. course_url is composed from that slug.
//
// Nullability is established from the node parser
// (linkedinApiSdk/src/courses/coursesSearchParser.ts), not from its result type.
// The parser DROPS a card whose slug or whose title it cannot read, so those two
// plus the composed URL are the only fields that are never null.
//
// The title is the card's one bold text, and the author, the release line and
// the viewer counter are read by their slots in the card rather than English copy
// (node 2026-11-30), so rows and fields come back on any interface language.
// duration_text alone is read from LinkedIn's English accessible form ("6 hours
// and 14 minutes"); the plugin opens the results page with `_l=en_US` (node
// 2026-12-01), so it fills on every account and is null only on a page LinkedIn
// still serves in another language, where the author and the release line are
// found only on a card that prints the short duration ("6h 14m"), as every card
// seen on 2026-11-30 did.
const LinkedinCoursePreview = z.object({
  course_slug: z.string().describe('The /learning/{slug} path segment, and the ONLY identity a course row carries: this vertical has no numeric id anywhere on the wire. A card whose slug cannot be read is dropped rather than returned half-formed, and a repeat of a slug already seen on this page is dropped too.'),
  course_url: z.string().describe('https://www.linkedin.com/learning/{course_slug}/ , composed from the slug, so it is stable and free of tracking parameters.'),
  title: z.string().describe('Course title, read off the card\'s single bold text run. A card whose title cannot be read is dropped, so this is never null.'),
  author: z.string().nullable().describe('The instructor, from the card\'s "By: <name>" line with the prefix stripped. A bare NAME: no member id, no vanity slug, so joining an instructor back to a LinkedIn profile needs a second search.'),
  duration_text: z.string().nullable().describe('Course length, NORMALISED rather than quoted: the parser reads LinkedIn\'s accessible form ("6 hours and 14 minutes", "1 day and 10 hours"), folds days into hours and re-prints it compactly ("34h 10m", "45m"). It is not the string on the card and not a number of minutes, so parse it if you need arithmetic. That form is English, read on the English page the search opens (node 2026-12-01), so it fills on every account; null on a page LinkedIn still serves in another language.'),
  released_text: z.string().nullable().describe('The release line VERBATIM, prefix included ("Released Jan 2026"). Free text, not a date, and unlike author the "Released " prefix is deliberately not stripped.'),
  viewers_text: z.string().nullable().describe('The viewer counter exactly as printed ("12,345 viewers", "1.2M viewers"). Kept as text on purpose: LinkedIn rounds the compact form, so there is no honest integer to parse it into.'),
  thumbnail_url: z.string().nullable().describe('Course artwork, widest rendition available. Best effort: a card renders several images and the most repeated asset is taken as the thumbnail.'),
  position: z.number().int().nullable().describe('The card\'s slot on THIS page, 0 based and page local, so it is not a rank across pages. Numbering happens before duplicate slugs are dropped, which can leave gaps. The parser always fills it, so null means the key was missing from the wire row.'),
}).passthrough();

// The SEVENTH row kind. ⚠️ product_slug is the wire's `product_id` renamed: the
// value is a /products/{slug}/ path segment, never a number, and this is the one
// vertical where real numeric ids sit beside it in the request - a field called
// product_id next to product_company invites feeding a slug into an id filter,
// which fails nowhere and returns an empty page.
const LinkedinProductPreview = z.object({
  product_slug: z.string().describe('The /products/{slug} path segment, and the ONLY identity a product row carries: this wire has no numeric id anywhere. ⚠️ The node calls this field product_id; it is NOT an id and must never be sent as one into product_category or product_company. A card whose slug cannot be read is dropped, and a repeat of a slug already seen on this page is dropped too.'),
  product_url: z.string().describe('https://www.linkedin.com/products/{product_slug}/ , composed from the slug, so it is stable and free of tracking parameters. Pasting it back into this tool\'s url field is refused: it is one product\'s page, not a search.'),
  name: z.string().describe('Product name, read off the card\'s single bold text run rather than out of English copy, so it survives a non-English interface. A card without one is dropped, so this is never null.'),
  category_text: z.string().nullable().describe('The category line as printed ("CRM Software").'),
  company: z.string().nullable().describe('The vendor, from the card\'s "By: <name>" line with the prefix stripped. A bare NAME: no organization id and no link, so it cannot be fed into product_company without a separate lookup.'),
  tagline: z.string().nullable().describe('The product\'s one-line pitch, picked as the longest remaining small-print run after the connections line (found by its place, on any interface language) and the "Top Features:" line (English, as the search opens the page in English since node 2026-12-01) are excluded.'),
  top_features: z.string().nullable().describe('The "Top Features:" line with the prefix stripped, a single comma-joined string rather than a list. Null when the card does not print one. Read off the English label: the page is opened in English (node 2026-12-01), so it fills on every account, and only a page LinkedIn still serves in another language reads null.'),
  connections_count: z.number().int().nullable().describe('How many of your connections can be asked about this product, parsed from the text below, so "1.2K" becomes 1200. ROUNDED, because the string it came from was: LinkedIn never printed an exact number.'),
  connections_text: z.string().nullable().describe('That same counter exactly as printed ("1.2K connections to ask about this product"). Kept alongside the number because the number is a rounding of it.'),
  logo_url: z.string().nullable().describe('Product artwork, widest rendition available. Best effort: a card renders several images and the most repeated asset is taken as the logo.'),
  position: z.number().int().nullable().describe('The card\'s slot on THIS page, 0 based and page local, so it is not a rank across pages. Numbering happens before dropped and duplicate cards are removed, which can leave gaps.'),
}).passthrough();

// The EIGHTH row kind. Closest to a company and still not one: no company urn on
// the wire, and the counter is students and alumni rather than employees.
// ⚠️ school_slug is the wire's `school_id` renamed, and here the reason is not
// the products one (numeric ids in the filters) but a nastier neighbour:
// param-id-lookup's `school` type returns REAL numeric school ids, so a row
// field called school_id would read as one of those.
const LinkedinSchoolPreview = z.object({
  school_slug: z.string().describe('The /school/{slug} path segment, and the ONLY identity a school row carries. ⚠️ The node calls this field school_id; it is a vanity slug, NOT the numeric id param_id_lookup returns for type=school, and the two are unrelated. ⚠️ It can be URL-ENCODED (an apostrophe arrives as %27) because the parser never decodes it; pass it through as-is or school_url stops matching.'),
  school_url: z.string().describe('https://www.linkedin.com/school/{school_slug}/ , composed from the slug, so it is stable and free of tracking parameters. Pasting it back into this tool\'s url field is refused: it is one school\'s page, not a search.'),
  name: z.string().describe('School name, read off the card\'s single bold text run rather than out of English copy, so it survives a non-English interface. A card without one is dropped, so this is never null.'),
  location_text: z.string().nullable().describe('The location line as printed ("Stanford, California"). Free text, never parsed into city / country. Positional rather than prefix-matched, so it stays correct on a non-English interface; simply absent on schools that print none.'),
  students_alumni_count: z.number().int().nullable().describe('How many students and alumni LinkedIn reports, parsed from the text below, so "448K" becomes 448000. ROUNDED, because the string it came from was: LinkedIn never printed an exact number. Not an employee count and not comparable to a company headcount.'),
  students_alumni_text: z.string().nullable().describe('That same counter exactly as printed ("448K students and alumni on LinkedIn").'),
  description: z.string().nullable().describe('The school blurb, picked as the longest small-print run once the students-and-alumni line is excluded.'),
  logo_url: z.string().nullable().describe('School logo, widest rendition available. Best effort: a card renders several images and the most repeated asset is taken as the logo.'),
  position: z.number().int().nullable().describe('The card\'s slot on THIS page, 0 based and page local, so it is not a rank across pages. Numbering happens before dropped cards are removed, which can leave gaps.'),
}).passthrough();

// author_ln_member_id / author_ln_id / author_company_ln_id were REMOVED
// 2026-08-20. The content-search parser sets author.profile_id to null
// unconditionally, and says why: the ACoA id is not in the SDUI stream this
// surface reads. All three could therefore only ever be null, which tells a
// caller nothing and invites branching - the same call as the retired is_tracked
// pair. The author is identified here by nickname + profile URL instead.
const LinkedinPostPreview = z.object({
  post_ln_id: z.string().nullable(),
  author_nickname: z.string().nullable()
    .describe('The /in/ slug. Null for an ORGANIZATION author: the parser detects the company case and skips member parsing.'),
  author_full_name: z.string().nullable(),
  author_headline: z.string().nullable(),
  author_profile_url: z.string().nullable()
    .describe('Clean /in/ URL, no query string. Null for an organization author, exactly like author_nickname - a filled name with a null profile_url is today the only signal that a post was published by a company page.'),
  author_picture_url: z.string().nullable()
    .describe('Author avatar, filled for members and organizations alike.'),
  content: z.string().nullable(),
  posted_at: z.string().nullable(),
  reactions_count: z.number().int().nullable(),
  comments_count: z.number().int().nullable()
    .describe('The comments the search result card counts, replies included as LinkedIn counts them. Null only when LinkedIn\'s page carries no count for the post or the executing browser runs an older plugin; 0 is a real zero.'),
  reshares_count: z.number().int().nullable()
    .describe('The reposts the search result card counts. Null only when LinkedIn\'s page carries no count for the post or the executing browser runs an older plugin; 0 is a real zero.'),
}).passthrough();

const LinkedinCommenterPreview = z.object({
  commenter_ln_member_id: z.string(),
  commenter_ln_id: z.string().nullable(),
  commenter_nickname: z.string().nullable(),
  commenter_full_name: z.string().nullable(),
  commenter_headline: z.string().nullable(),
  commenter_picture_url: z.string().nullable(),
  comment_ln_id: z.string(),
  content: z.string(),
  posted_at: z.string().nullable(),
  reactions_count: z.number().int().describe('SUM of every reaction bucket on the comment, not a like count.'),
  comment_permalink: z.string().nullable().describe('Public deep link to this comment.'),
  replies_count: z.number().int().describe('How many replies the comment has, as a count: the row carries no replies array. Read the replies themselves with scrape_linkedin_get_comment_replies, by this row\'s comment_ln_id.'),
  impressions_count: z.number().int().nullable()
    .describe('How many times LinkedIn showed the comment. LinkedIn tells it for the executing account\'s OWN comments only, so the field is null on everyone else\'s comment: null means "not ours", not zero.'),
  is_pinned: z.boolean(),
  is_edited: z.boolean(),
  is_own: z.boolean().describe('Commenter matches one of the team’s managed accounts (same rule as sync).'),
  // `is_stored` / `linkedin_comment_sid` were declared here (and therefore in the
  // published spec, as REQUIRED members) but the surface has never emitted either:
  // they were resolvable only against a tracked post, and that entity was retired
  // 2026-08-09. A generated client waiting on them waits forever, so they are gone
  // rather than nulled: this read is transient by definition and stores nothing.
}).passthrough();

const LinkedinEngagerPreview = z.object({
  reactor_ln_member_id: z.string(),
  reactor_ln_id: z.string().nullable(),
  reactor_nickname: z.string().nullable(),
  reactor_full_name: z.string().nullable(),
  reactor_headline: z.string().nullable(),
  reactor_picture_url: z.string().nullable(),
  reaction_type: z.enum(['like', 'celebrate', 'support', 'love', 'insightful', 'funny', 'interested'])
    .describe('The reaction, in OUR write vocabulary (the same names react_linkedin_post takes; wire INTEREST reads as insightful, MAYBE as interested). Until 2026-08-21 the wire names leaked here lowercased.'),
  reacted_at: z.string().nullable(),
  is_own: z.boolean(),
  // Same phantom pair as the commenter preview above, same reason: `is_stored` /
  // `linkedin_engagement_sid` were REQUIRED here and in the published spec, and the
  // surface has never emitted either. `.passthrough()` widens what may arrive, it
  // does not make a declared member optional, so every real response failed this
  // schema. Removed rather than nulled.
}).passthrough();

const LinkedinResharerPreview = z.object({
  resharer_ln_member_id: z.string(),
  resharer_ln_id: z.string().nullable(),
  resharer_nickname: z.string().nullable(),
  resharer_full_name: z.string().nullable(),
  resharer_headline: z.string().nullable(),
  resharer_picture_url: z.string().nullable(),
  resharer_commentary: z.string().nullable().describe('Text added when resharing (empty for a plain reshare).'),
  reshare_urn: z.string().nullable().describe('The reshare’s own activity URN. Feed it back into get-post-comments/-reactors to scrape the reshare itself.'),
  is_own: z.boolean(),
}).passthrough();


// One typeahead option. The node hands back exactly {id, display_value,
// subtitle?} and nothing else: no entity_urn, no image_url, no headline (those
// three are Sales-Navigator-only fields of the twin below). `subtitle` is the
// option's second visible line and is ABSENT on the wire, not null, for the six
// types that render a single line, so the backend fills it in as null here.
const LinkedinParamIdPreview = z.object({
  type: LookupType.describe('Echo of the requested type, so a caller batching several lookups can tell the rows apart.'),
  id: z.string().describe('The raw filter value the picked option feeds, e.g. location "104001442", company "167560", people "ACoAAADnFr8Brc7l...". Not a urn. Goes into the filter member verbatim.'),
  display_name: z.string().describe('The option label, LinkedIn\'s first visible line (wire display_value).'),
  subtitle: z.string().nullable().describe('The option\'s second line: member headline for people/connections, industry for company. null for the other six types, which render one line.'),
}).passthrough();

const LinkedinSalesNavParamIdPreview = z.object({
  type: z.string(),
  id: z.string().describe('Opaque SN facet id. Feed it VERBATIM into the SN search filters (company "urn:li:organization:1441", geo "100506914", …).'),
  display_name: z.string().nullable(),
  headline: z.string().nullable(),
  entity_urn: z.string().nullable(),
  image_url: z.string().nullable(),
}).passthrough();

// The Recruiter search hit: the common LinkedinPersonPreview set, every field
// filled where LinkedIn Recruiter showed it (unlike the two people-search
// engines, whose card list exposes only a name and a picture), plus the
// recruiter-only facts after it. connection_degree spells the talent wire's
// network distance ('1st' | '2nd' | '3rd' | 'out_of_network').
const LinkedinRecruiterPersonPreview = LinkedinPersonPreview.extend({
  recruiter_id: z.string().describe('The Recruiter (talent) profile id, AEMAA…: what send_linkedin_recruiter_message addresses as recipient_profile_id. Same member as ln_member_id.'),
  industry: z.string().nullable(),
  can_send_inmail: z.boolean().nullable().describe('LinkedIn says this seat may InMail the member right now.'),
  open_to_work: z.boolean().nullable().describe('The member signalled openness to new opportunities.'),
  connections_count: z.number().int().nullable(),
  anonymized: z.boolean().describe('LinkedIn hid the name (out-of-network privacy); the names are what it showed.'),
}).passthrough();

// Result envelope factory: item is always null; the transient list + paging +
// journal row live in result. `paging` schema varies (page-numbered / cursor /
// null for single-shot lookups); `extra` carries per-verb response fields.
const runResult = (
  rowSchema: z.ZodTypeAny,
  pagingSchema: z.ZodTypeAny,
  extra: z.ZodRawShape = {},
) => z.object({
  rows: z.array(rowSchema).describe('The transient result list, in LinkedIn’s order; NOTHING persisted.'),
  paging: pagingSchema,
  data_request: DataRequestJournalRow,
  ...extra,
}).passthrough();

// All 20 verbs share these annotations (research §Shared per-call semantics):
// not read-only (spends rate budget, writes the journal),
// not idempotent (a repeat call without idempotency_key re-executes).
const SCRAPE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const STUB = '⛔ NOT SHIPPED YET. The contract is locked and validated now but the plugin verb is not built. Every valid, allowed call returns 501 not_implemented (context.reason=blocked_on_plugin) with no journal row; do not retry.';

const base = {
  service: 'linkedin',
  // Every tool of this package dispatches a read to the account's browser.
  pacedBucket: 'scraping',
  entity: 'linkedin_scraping',
  mount: 'linkedin.scraping',
} as const;

const rt = (path: string) => ({ service: 'linkedin' as const, method: 'POST' as const, pathTemplate: `/api/linkedin-scraping/${path}` });

// ═══════════════════════════════════════════════════════════════
// The url half of the twelve merged search verbs.
// ═══════════════════════════════════════════════════════════════
//
// One prefix per vertical, copied VERBATIM from the backend's own
// LinkedinScrapingSearchRequest::urlPrefix() implementations (which feed a
// Laravel `starts_with:` rule) and cross-checked against the node's URL regexes.
// The two Sales Navigator prefixes carry NO trailing slash and the other seven
// do; that asymmetry is LinkedIn's, not a typo, and copying it wrong here would
// refuse a URL the backend accepts.
//
// 🛑 KEEP THIS TABLE IN SYNC WITH THE BACKEND. `.startsWith()` renders as a
// JSON-schema `pattern`, so a wrong-vertical URL is refused at the edge with a
// readable message instead of costing a round trip for a 422 invalid_search_url.
// That is the whole reason the check is duplicated here: with twelve
// near-identical search tools, pasting an events URL into the jobs tool is the
// likely mistake, and the local refusal names the prefix it wanted. On products
// and schools the likely mistake is different and worse: `/products/{slug}/` and
// `/school/{slug}/` are ONE row's own page and are exactly what those tools' rows
// link to, so a caller round-trips a row back into the search and gets zero rows
// at success.
const PREFIX = {
  people: 'https://www.linkedin.com/search/results/people/',
  salesNavPeople: 'https://www.linkedin.com/sales/search/people',
  salesNavLeadList: 'https://www.linkedin.com/sales/lists/people/',
  companies: 'https://www.linkedin.com/search/results/companies/',
  salesNavCompanies: 'https://www.linkedin.com/sales/search/company',
  serviceProviders: 'https://www.linkedin.com/search/results/services/',
  posts: 'https://www.linkedin.com/search/results/content/',
  jobs: 'https://www.linkedin.com/jobs/search-results/',
  events: 'https://www.linkedin.com/search/results/events/',
  groups: 'https://www.linkedin.com/search/results/groups/',
  // ⚠️ LEARNING, not /courses/. The screen behind the courses vertical is
  // LinkedIn Learning and the node's regexp is
  // ^https://www\.linkedin\.com/search/results/learning/ , so a prefix written
  // from the vertical's NAME would refuse every URL a caller can actually paste.
  courses: 'https://www.linkedin.com/search/results/learning/',
  // Route name and screen path agree here, unlike courses above. The near miss
  // is `/products/{slug}/`, a single product's page rather than a search.
  products: 'https://www.linkedin.com/search/results/products/',
  // The near miss is `/school/{slug}/` (SINGULAR), one school's page, which is
  // what this vertical's own rows link to.
  schools: 'https://www.linkedin.com/search/results/schools/',
  // The talent search: /talent/search and /talent/search/advanced, the URL the
  // Recruiter client shows after a search. It carries NO filters, only the
  // searchHistoryId of the search LinkedIn keeps on the seat, which the url half
  // replays (a URL without one is a 422: it names no search).
  recruiterPeople: 'https://www.linkedin.com/talent/search',
} as const;

/**
 * The `url` field: the pasted-URL half of the XOR. Nullable on purpose, because
 * an agent that builds arguments programmatically writes `url: null` on the
 * filters half and the backend accepts exactly that (`nullable`, and an empty
 * value trips neither `prohibits` nor the other side's `required_without`).
 * Refusing it here would be stricter than the route for no gain.
 */
// 15000 is the backend's bound for a search link (LinkedinSearchUrlRule::MAX_LENGTH):
// a Sales Navigator link keeps its arguments in the # past 4140 characters and
// runs to several thousand, so 2048 refused the links people actually copy.
const searchUrl = (prefix: string, note = '') => z.string().max(15000).startsWith(prefix).nullable().optional()
  .describe(`EXCLUSIVE with \`filters\`: send url OR filters, never both (422) and never neither (422). A search URL built in the LinkedIn UI, and the escape hatch for everything the filter vocabulary cannot express. MUST start with ${prefix} : a URL from another LinkedIn search screen is refused here and again by the backend (422 invalid_search_url), because running it would silently scrape the wrong thing.${note}`);

// The Sales Navigator people search takes a second kind of link: a lead list's
// (`/sales/lists/people/<id>`), which the node runs as the search filtered by
// that list (salesLeadListSearchUrl in linkedin.api.sdk). Two shapes, so a
// regex in place of `.startsWith()`: the search prefix as before, or the list
// prefix with the list's numeric id, which is what the node takes and what the
// backend mirrors (LinkedinScrapingSearchSalesNavPeopleRequest::urlPageRules()).
const salesNavPeopleSearchUrl = z.string().max(15000)
  .regex(/^https:\/\/www\.linkedin\.com\/sales\/(search\/people|lists\/people\/\d+([\/?#]|$))/)
  .nullable().optional()
  .describe(`EXCLUSIVE with \`filters\`: send url OR filters, never both (422) and never neither (422). A search URL built in the Sales Navigator UI, and the escape hatch for everything the filter vocabulary cannot express. MUST start with ${PREFIX.salesNavPeople} , or be the link of a lead list, ${PREFIX.salesNavLeadList}<id> : the list is read as the people search filtered by that list, the link's own page and sort are ignored (pass \`page\`), and the list has to be one the executor's seat can open. A URL from another LinkedIn screen is refused here and again by the backend (422 invalid_search_url).`);

/** The `page` field, shared by the eleven page-numbered search verbs. */
const pageField = (note = '') => z.number().int().min(1).max(100).optional()
  .describe(`LinkedIn page number, default 1; ONE page per call, so re-call with page + 1 while paging.has_more.${note}`);

/** What a pasted URL's own offset does when our page number disagrees with it. */
const OUR_PAGE_WINS = ' On the url half OUR number wins: the offset or page parameter baked into the pasted URL is overwritten, while every other parameter rides through untouched.';

export const linkedinScrapingTools: ToolDefinition[] = [
  {
    ...base,
    name: 'scrape_linkedin_search_people',
    description:
      'One page of a regular LinkedIn people search, addressed EITHER by `filters` OR by a pasted search `url`: exactly one of the two, never both, never neither. Use filters when the agent composes the search itself, url for a search already built in the LinkedIn UI or for anything the filter vocabulary cannot express. Same engine and the same person rows either way; page on with paging.has_more. Rows carry the card\'s headline, location and degree badge next to the identity (position / company_name are Recruiter-only). commercial_use_limit_hit true means LinkedIn\'s monthly search paywall fired and rows may be truncated: switch to the Sales Navigator people tool or wait for the reset.',
    toolClass: 'typical',
    route: rt('search-people'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.people),
      filters: PeopleSearchFilters.nullable().optional(),
      page: pageField(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinPersonPreview, PageNumberPaging, {
      commercial_use_limit_hit: z.boolean().describe('LinkedIn’s people-search commercial-use-limit upsell fired (wire wasStrike), so rows may be truncated; switch to the SN engine or wait for the monthly reset.'),
    })),
    annotations: { title: 'Scrape LinkedIn people search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_sales_nav_people',
    description:
      'One page of a Sales Navigator people search: richer facets than the regular engine (seniority, function, tenure, headcount, company type), no commercial-use limit, SN URNs (sn_id) on the rows. Every row carries the lead\'s current position and company (with the numeric company_ln_id), region, degree, seniority, tenure, About text and Sales Navigator badges, read from the search page\'s own answer at no extra cost, and paging.total is LinkedIn\'s count of the search. Addressed EITHER by `filters`, which carry the COMPLETE SN facet vocabulary, OR by a pasted /sales/search/people `url` (a lead list link, /sales/lists/people/<id>, is taken too): exactly one of the two. Typeahead members take [{id, text, exclude}] values from scrape_linkedin_sales_nav_param_id_lookup; the static-enum members list their ids inline and need no lookup. Needs an SN-capable executor (a non-SN own account gets 422 sales_nav_required; the auto-pick filters to SN seats).',
    toolClass: 'typical',
    route: rt('search-sales-nav-people'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: salesNavPeopleSearchUrl,
      filters: SalesNavPeopleSearchFilters.nullable().optional(),
      page: pageField(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinSalesNavPersonPreview, SalesNavPageNumberPaging)),
    annotations: { title: 'Scrape Sales Navigator people search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_service_providers',
    description:
      "One page of LinkedIn's service-provider marketplace (freelancers and agencies), addressed EITHER by `filters` (keywords, LinkedIn's own numeric service-category and geo ids, connection degree, profile language) OR by a pasted /search/results/services/ `url`, which is how to reach anything those five cannot express: exactly one of the two. Rows are the same person previews the people search returns, because the services screen carries no ratings and no service labels in its results, only provider profiles.",
    toolClass: 'typical',
    route: rt('search-service-providers'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.serviceProviders),
      filters: ServiceProviderSearchFilters.nullable().optional(),
      page: pageField(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinServiceProviderPreview, PageNumberPaging)),
    annotations: { title: 'Scrape service-provider search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_jobs',
    description:
      "One page of a LinkedIn JOB-POSTING search, addressed EITHER by `filters` (keywords is REQUIRED here, which no other engine on this surface demands) OR by a pasted /jobs/search-results/ `url`, which is the only way to hybrid or on-site work, several locations, a radius around one, verified jobs and the other facet segments LinkedIn ships: exactly one of the two. Rows are postings keyed by job_ln_id, with a tracking-free /jobs/view/ URL, title, hiring company, location plus workplace_type, listing age, the salary line as printed, and the Easy Apply / early-applicant / verified flags. Rows and fields come back on every account: the results page is opened in English (node 2026-12-01), so the card text is English, and a page LinkedIn still serves in another language reads too, its text as printed there. Page on with has_more, never on paging.total.",
    toolClass: 'typical',
    route: rt('search-jobs'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.jobs, OUR_PAGE_WINS),
      filters: JobSearchFilters.nullable().optional(),
      page: pageField(OUR_PAGE_WINS),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinJobPreview, CountedPageNumberPaging)),
    annotations: { title: 'Scrape job-posting search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_events',
    description:
      "One page of a LinkedIn EVENT search. `filters` carries keywords and NOTHING else (this engine has no location, date, type or organizer facet, and any other key is refused by name), so a pasted /search/results/events/ `url` is the only way to any facet the events screen itself offers: send exactly one of the two. Rows are events keyed by event_ln_id, with a tracking-free /events/ URL, title, the date and location lines as printed, the organizer when the card names one, the blurb, the attendee counter (0 is real, null is unread) and a cover image. Rows and fields come back on any interface language, and since the results page is opened in English (node 2026-12-01) so do the two reads that need the English page, organizer and the zero-attendee state (attendee_count 0); only a page LinkedIn still serves in another language leaves them null. Page on with has_more, never on paging.total.",
    toolClass: 'typical',
    route: rt('search-events'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.events, OUR_PAGE_WINS),
      filters: EventSearchFilters.nullable().optional(),
      page: pageField(OUR_PAGE_WINS),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinEventPreview, CountedPageNumberPaging)),
    annotations: { title: 'Scrape event search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_groups',
    description:
      "One page of a LinkedIn GROUP search, the fifth row kind on this surface. `filters` carries keywords and nothing else, exactly like the events search, so a pasted /search/results/groups/ `url` is the only way to anything the groups screen offers beyond a keyword: send exactly one of the two. Rows are groups keyed by group_ln_id, with a /groups/ URL, the name, Public or Private, the member counter both as printed and parsed (0 is real, null is unread), a best-effort blurb and a logo. Rows and fields come back on any interface language, privacy included: it is read off the English \"Public Group\" / \"Private Group\" label, and the results page is opened in English (node 2026-12-01), so it fills on every account and is null only on a page LinkedIn still serves in another language. Page on with has_more, never on paging.total.",
    toolClass: 'typical',
    route: rt('search-groups'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.groups, OUR_PAGE_WINS),
      filters: GroupSearchFilters.nullable().optional(),
      page: pageField(OUR_PAGE_WINS),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinGroupPreview, CountedPageNumberPaging)),
    annotations: { title: 'Scrape group search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_courses',
    description:
      'One page of a LinkedIn LEARNING course search, the sixth row kind here: `filters` OR a pasted /search/results/learning/ `url` (that screen, NOT /courses/), exactly one of the two. filters is a REQUIRED keywords plus two closed vocabularies, difficulty and time_to_complete, whose snake_case values the NODE maps onto LinkedIn\'s own labels, so never send a label yourself; the screen\'s software and subject facets need the url form. Rows are courses keyed by course_slug (this wire has no numeric id), with a tracking-free /learning/ URL, title, instructor, a normalised duration, the release and viewer lines as printed, and artwork. Rows and fields come back on any interface language, duration_text included: it is read from LinkedIn\'s English accessible form, and the results page is opened in English (node 2026-12-01). Only a page LinkedIn still serves in another language reads it null, and there author and released_text also need the card\'s short duration ("6h 14m"). Page on has_more, never on paging.total.',
    toolClass: 'typical',
    route: rt('search-courses'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.courses, OUR_PAGE_WINS),
      filters: CourseSearchFilters.nullable().optional(),
      page: pageField(OUR_PAGE_WINS),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinCoursePreview, CountedPageNumberPaging)),
    annotations: { title: 'Scrape LinkedIn Learning course search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_products',
    description:
      'One page of a LinkedIn PRODUCT search, the seventh row kind here: `filters` OR a pasted /search/results/products/ `url`, exactly one of the two. filters is a REQUIRED keywords plus a one-way free_version toggle and two arrays of digit-string ids that come from DIFFERENT places: product_category from param-id-lookup type=product_category, product_company from the ordinary organization id space. Nothing reconciles them, so a swapped id returns an empty page, not an error. Rows are product pages keyed by product_slug (the wire calls it product_id, but it is a slug and must never be sent back as an id), with a tracking-free /products/ URL, name, vendor, tagline, top features and a connections counter. Rows and fields come back on any interface language, top_features included: it is read through its English "Top Features:" label, and the results page is opened in English (node 2026-12-01); only a page LinkedIn still serves in another language reads it null. Page on has_more, never on paging.total.',
    toolClass: 'typical',
    route: rt('search-products'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.products, OUR_PAGE_WINS),
      filters: ProductSearchFilters.nullable().optional(),
      page: pageField(OUR_PAGE_WINS),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinProductPreview, CountedPageNumberPaging)),
    annotations: { title: 'Scrape LinkedIn product search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_schools',
    description:
      'One page of a LinkedIn SCHOOL search, the eighth row kind here: `filters` OR a pasted /search/results/schools/ `url`, exactly one of the two. filters is a REQUIRED keywords and NOTHING else, the same one-member shape the events search has, so every facet the schools screen offers lives only in the url form. There is NO school-id filter: the ids param_id_lookup returns for type=school fit nothing here. Rows are school pages keyed by school_slug (the wire calls it school_id, it is a slug, it can be URL-encoded, and it is not that lookup id), with a tracking-free /school/ URL, name, location line, a students-and-alumni counter and a blurb. Rows and fields come back on any interface language. Page on has_more, never on paging.total.',
    toolClass: 'typical',
    route: rt('search-schools'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.schools, OUR_PAGE_WINS),
      filters: SchoolSearchFilters.nullable().optional(),
      page: pageField(OUR_PAGE_WINS),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinSchoolPreview, CountedPageNumberPaging)),
    annotations: { title: 'Scrape LinkedIn school search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_similar_profiles',
    description:
      'LinkedIn’s "people also viewed" browsemap for ONE seed profile: lookalike expansion from a known-good persona. Address the seed by any identifier in `profile`: the wire navigates by the vanity slug, and for a URN or a member number the slug is found for you. Returns ~20 cards; rows carry ln_member_id + nickname + full_name + headline (no ACoAA id, no avatar, no degree). One-shot list (no pagination); limit caps the cards.',
    toolClass: 'typical',
    route: rt('similar-profiles'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      profile: ProfileTarget,
      limit: z.number().int().min(1).max(100).optional().describe('Default 25.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinPersonPreview, z.null())),
    annotations: { title: 'Scrape similar profiles', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_companies',
    description:
      'One page of a regular LinkedIn company search, addressed EITHER by `filters` (keywords, geo ids, industry ids, headcount buckets) OR by a pasted /search/results/companies/ `url`: exactly one of the two, never both, never neither. Rows are company previews, not people, carrying the card\'s industry, followers (LinkedIn\'s rounded count) and location next to the identity. Same engine and the same company rows either way; page on with paging.has_more. For revenue, growth, follower, Fortune and buying-signal facets use scrape_linkedin_search_sales_nav_companies instead: this engine has none of them.',
    toolClass: 'typical',
    route: rt('search-companies'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.companies),
      filters: CompanySearchFilters.nullable().optional(),
      page: pageField(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinCompanyPreview, PageNumberPaging)),
    annotations: { title: 'Scrape LinkedIn company search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_sales_nav_companies',
    description:
      'One page of a Sales Navigator ACCOUNT search, the one engine here that filters on annual revenue, company and per-department headcount growth, department headcount, follower buckets, Fortune tier and buying signals (leadership changes, funding events). Addressed EITHER by `filters`, whose typeahead members take ids from scrape_linkedin_sales_nav_param_id_lookup while the static enums are inline, OR by a pasted /sales/search/company `url`: exactly one of the two. SN-capable executor required.',
    toolClass: 'typical',
    route: rt('search-sales-nav-companies'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.salesNavCompanies),
      filters: SalesNavCompanySearchFilters.nullable().optional(),
      page: pageField(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinCompanyPreview, PageNumberPaging)),
    annotations: { title: 'Scrape Sales Navigator company search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_similar_companies',
    description:
      `LinkedIn’s "similar companies / pages people also viewed" list for ONE target company: lookalike account expansion. One-shot list.`,
    toolClass: 'typical',
    route: rt('similar-companies'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      company: CompanyTarget,
      limit: z.number().int().min(1).max(50).optional().describe('Default 10.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinCompanyPreview, z.null())),
    annotations: { title: 'Scrape similar companies', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_company_employees',
    description:
      `List the people currently working at ONE company (the company page’s "employees" people-search, page-numbered). Heavy, page-numbered list.`,
    toolClass: 'typical',
    route: rt('company-employees'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      company: CompanyTarget,
      page: z.number().int().min(1).max(100).optional().describe('Default 1.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinPersonPreview, PageNumberPaging)),
    annotations: { title: 'Scrape company employees', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_company_decision_makers',
    description:
      `Sales Navigator’s decision-makers panel for ONE company: the bounded, seniority-weighted leadership/buying-committee list SN computes, in the Sales Navigator row shape (position, company, region, degree, seniority, tenure, About text, badges). SN-capable executor required.`,
    toolClass: 'typical',
    route: rt('company-decision-makers'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      company: CompanyTarget,
      limit: z.number().int().min(1).max(50).optional().describe('Default 25.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinSalesNavPersonPreview, z.null())),
    annotations: { title: 'Scrape company decision makers', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_posts',
    description:
      'LinkedIn content search: find POSTS by keywords, recency or author. The discovery front door for post-engagement plays (feed the returned post_ln_id into the commenters / reactors / resharers tools). Addressed EITHER by `filters` (keywords REQUIRED) OR by a pasted /search/results/content/ `url`, which the node parses back into the same filter object: exactly one of the two, never both, never neither. CURSOR paginated, unlike every other search here: feed paging.next_cursor back verbatim and size the page with page_size. A page is the end only when LinkedIn itself answers that the window is empty; an answer the platform cannot read is refused (503 linkedin_page_unreadable, retry in a minute), never returned as an empty page. Each row carries reactions_count, comments_count and reshares_count as the result card counts them, so a post nobody commented on can be skipped before its comments are read.',
    toolClass: 'typical',
    route: rt('search-posts'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.posts),
      filters: PostSearchFilters.nullable().optional(),
      // The one engine on this surface with cursor paging instead of a page
      // number, which is why these two fields are written out here rather than
      // taken from pageField(). Both halves of the XOR page the same way.
      page_size: z.number().int().min(1).max(50).nullable().optional().describe('Rows per page (1..50); default 10. The cap is LinkedIn\'s: its content search serves at most 50 posts per page and answers a larger request with an empty page, so 51+ is refused (422 page_size_above_linkedin_max) rather than returned as 3 rows with has_more false. Ask for 50 or fewer and follow paging.next_cursor. The first page may carry up to 3 rows when you ask for fewer: every content search opens with a cluster of 3.'),
      cursor: z.string().max(2048).nullable().optional().describe('Opaque resume token from paging.next_cursor; null/omitted = first page.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinPostPreview, CursorPaging)),
    annotations: { title: 'Scrape post search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_get_post_comments',
    description:
      'Direct LinkedIn read (bypasses our DB): one page of the COMMENTS on ONE post, live. This is the only comments read there is - a row carries the comment AND the person who wrote it (content, posted_at, comment_permalink, reactions_count, replies_count, is_pinned, is_edited + member id, nickname, name, headline), annotated with is_own, so reading "what was written" and "who commented" is a single call and never two. Target any post by URL, activity URN, or the backend urn a company-page post / newsletter issue / group thread carries (share, ugcPost, groupPost) in post. Top-level comments only: replies_count is a count; scrape_linkedin_get_comment_replies reads the replies by comment_ln_id. Order with sort_order; one wire page per call, page on with cursor. A post LinkedIn serves no comment thread for to the reading account (deleted, not visible to it, or published within the last hour) answers 404 target_not_found, recoverable false; for a new post ask again later under a new idempotency_key.',
    toolClass: 'complex',
    route: rt('get-post-comments'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      post: z.string().max(512).describe('The post, named any way you have it. LinkedIn files a post\'s comments under its social thread (the ugcPost or groupPost urn for those posts, the activity urn for a share post) and a wrong key fails quietly: the activity urn of a ugcPost post reads an EMPTY list newest-first and a first page with total 0 and no next cursor by relevance (live 2026-09-16), a share urn reads empty. So a `urn:li:ugcPost:<id>` or `urn:li:groupPost:<group>-<post>`, or a link carrying one (a `-ugcPost-<id>-` share link), is the thread and reads in one wire page; an `urn:li:activity:<id>` (bare, in a feed permalink or in a `/posts/<slug>-activity-<id>-<hash>` share link) or a `urn:li:share:<id>` costs one post read first (cached 7 days, so only the first call on a post pays it). result.post.post_ln_id is the urn the list was read by: page on with it to skip the read. A linkedin.com link with no id in it (a bare slug URL) adds one more page load to find the urn. An `lnkd.in` shortlink (the form Copy link to post mints) is expanded server-side and its slug id lifted locally, one wire page like any id-carrying URL; one that expands to a non-LinkedIn target is refused 422 post_not_resolvable, and so is a post the read returns null for (deleted, or not visible to the executing account). The post does NOT need to be tracked or owned by you.'),
      page_size: z.number().int().min(1).max(100).optional().describe('Default 50; one wire page per call.'),
      sort_order: z.enum(['RELEVANCE', 'CHRONOLOGICAL', 'REVERSE_CHRONOLOGICAL']).optional().describe('Order of the comment list. RELEVANCE is LinkedIn\'s own default and what you get when this is omitted; REVERSE_CHRONOLOGICAL is "Most recent" in the UI, CHRONOLOGICAL walks oldest-first. Polling a watched post for new comments wants REVERSE_CHRONOLOGICAL, because under relevance a new comment is not guaranteed to be on page 1. A cursor belongs to the order it was issued under - do not resume a walk with a different sort_order.'),
      cursor: z.string().nullable().optional().describe('Opaque resume token from paging.next_cursor; null = first page. Not bound to the account that read the page before: any account resumes it.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinCommenterPreview, CursorPaging, {
      post: ResolvedPost,
      skipped_invalid_rows: z.number().int().describe('Wire comments with urn=null / no decodable author skipped; a comment written by a company page has no member id and is counted here.'),
    })),
    annotations: { title: 'Scrape post comments', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_get_comment_replies',
    description:
      'Direct LinkedIn read (bypasses our DB): one page of the REPLIES under ONE comment, live, the half scrape_linkedin_get_post_comments cannot read (its wire fetches no replies; replies_count there is a count). Same row shape as the comments read: the reply AND who wrote it (content, posted_at, comment_permalink, reactions_count + member id, nickname, name, headline), annotated with is_own. Target the comment by its urn as the comments read returns it in comment_ln_id (urn:li:comment:(activity:<postId>,<commentId>)), or in LinkedIn\'s fsd form (urn:li:fsd_comment:(<commentId>,urn:li:activity:<postId>)); the replies under a comment on a ugcPost, share or groupPost thread are not readable this way (422 comment_urn_not_activity_thread, nothing dispatched). LinkedIn picks the page size, there is no page_size here: the first page holds the newest replies, oldest first, and cursor walks to OLDER ones while paging.has_more says some remain. is_pinned and is_edited are always false on a reply.',
    toolClass: 'complex',
    route: rt('get-comment-replies'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      comment_urn: z.string().max(512).describe('The comment whose replies to read: urn:li:comment:(activity:<postId>,<commentId>) as scrape_linkedin_get_post_comments returns it in comment_ln_id, or the fsd form urn:li:fsd_comment:(<commentId>,urn:li:activity:<postId>). Comments on activity threads only.'),
      cursor: z.string().nullable().optional().describe('Opaque resume token from paging.next_cursor; null = the first page, the newest replies. Each page is older than the one before.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinCommenterPreview, CursorPaging, {
      post: ResolvedPost.describe('The activity the comment threads under (post_ln_id = urn:li:activity:<postId>), lifted off the comment urn.'),
      comment: z.object({ comment_ln_id: z.string() }).passthrough().describe('The comment the replies were read under, in the public urn form.'),
      skipped_invalid_rows: z.number().int().describe('Wire replies with urn=null / no decodable author skipped; a reply written by a company page has no member id and is counted here.'),
    })),
    annotations: { title: 'Scrape comment replies', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_get_post_reactors',
    description:
      'Direct LinkedIn read (bypasses our DB): live pull of who is reacting to ONE post - or ONE COMMENT - right now, as transient reactor objects with reaction_type in OUR write vocabulary (interested = the event-post reaction), annotated with is_own. Target a post by URL or urn in any family (activity, share, ugcPost, groupPost) in post, or target a comment by its urn (either form: urn:li:comment:(...) or the fsd urn:li:fsd_comment:(...)) to read the comment\'s reactors. LinkedIn files a post\'s reactions under its social thread, which is the ugcPost or groupPost urn for those posts and the activity urn for a share post; this tool names the thread for you and result.post.post_ln_id is the urn the feed was read by. One wire page per call; page on with cursor.',
    toolClass: 'complex',
    route: rt('get-post-reactors'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      post: z.string().max(512).describe('A post URL, a post urn in any family, or a COMMENT urn (public or fsd form - passed to the wire verbatim, no post read: a comment IS the entity). Cheapest is the thread itself: a `urn:li:ugcPost:<id>` or `urn:li:groupPost:<group>-<post>`, or a URL carrying one (a `-ugcPost-<id>-` share link, a `/feed/update/urn:li:ugcPost:<id>/` permalink), read directly. An `urn:li:activity:<id>` (bare, in a feed permalink or in a `/posts/<slug>-activity-<id>-<hash>` share link) and a `urn:li:share:<id>` cost one extra post read first, the same read as enrich_linkedin_post_details and cached 7 days, so only the first call on a post pays it: an activity urn does not say whether it wraps a ugcPost or a share post, and the reactions read by the wrong key come back as an empty page. So if you already hold a post\'s post_urn and it is a ugcPost, pass that. A repost without commentary reads the original\'s reactions. An `lnkd.in` shortlink is expanded server-side at no cost; a linkedin.com link with no id in it (a bare slug URL) is resolved by opening the page through get_activity_urn_by_url, one more page load, cached 7 days. A post LinkedIn returns no post for (deleted, or not visible to the executing account) is refused 422 post_not_resolvable. The post does NOT need to be tracked or owned by you.'),
      page_size: z.number().int().min(1).max(100).optional().describe('Default 50.'),
      cursor: z.string().nullable().optional().describe('Opaque resume token; null = first page.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinEngagerPreview, CursorPaging, {
      post: ResolvedPost,
      skipped_null_actors: z.number().int().describe('Banned/suspended reactor slots skipped (KNOWLEDGE §7a).'),
    })),
    annotations: { title: 'Scrape post reactors', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_get_post_resharers',
    description:
      'Direct LinkedIn read (bypasses our DB): live pull of the profiles that RESHARED one post, the third and typically highest-intent leg of the engagement trio. Targeting mirrors the reshare feed\'s own grammar (2026-08-21): a post URL, an activity URN, or a backend urn:li:share: / urn:li:ugcPost: urn verbatim - NOT urn:li:groupPost:, which is refused 422 reshare_target_unsupported (a group post has no reshare feed). is_own annotated. When exposed, resharer_commentary carries the added text and reshare_urn is the reshare’s own activity URN (feed it back into get-post-comments / -reactors). One wire page per call; page on with cursor.',
    toolClass: 'complex',
    route: rt('get-post-resharers'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      post: z.string().max(512).describe('A post URL, an activity URN, or a backend post urn (`urn:li:share:<id>` / `urn:li:ugcPost:<id>`, passed verbatim). NOT `urn:li:groupPost:` - the reshare feed refuses it, so we refuse it locally by name. URL forms are parsed locally at no extra cost; a link with no id in it (a shortlink, a bare slug URL) is resolved by opening the page through get_activity_urn_by_url, which adds one extra page load to this call and is cached 7 days. The post does NOT need to be tracked or owned by you.'),
      page_size: z.number().int().min(1).max(100).optional().describe('Default 50.'),
      cursor: z.string().nullable().optional().describe('Opaque resume token; null = first page.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinResharerPreview, CursorPaging, {
      post: ResolvedPost,
    })),
    annotations: { title: 'Scrape post resharers', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_param_id_lookup',
    description:
      'Facet-id typeahead for the REGULAR (non Sales Navigator) search: turn a human term ("United States", "SaaS", "Acme") into the id a filter member needs. One type per call, and the type picks the member: people → followers_of, connections → connections_of, location → locations, company → current_companies, industry → industries, service_category → service_categories. Rows are the dropdown itself, best match first, about ten of them, with no paging and no size knob. An empty rows list means the dropdown offered nothing for that term, which is an answer, not an error. It types into the account\'s already-open tab, so no page is loaded, no search is spent and the people-search commercial-use limit is untouched. Cheapest method here. Sales Navigator ids are a different space: use scrape_linkedin_sales_nav_param_id_lookup.',
    toolClass: 'trivial',
    route: rt('param-id-lookup'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      type: LookupType,
      query: z.string().min(1).max(100).describe('The human term to resolve. Always required: a typeahead has nothing to offer without typed text, and every one of the nine types is a text box.'),
      // No `limit`. The wire declares three query params (browser_sid, type,
      // query) and LinkedIn answers a fixed short dropdown with no total and no
      // cursor, so there is nothing to size. A limit here would be a knob that
      // reads as if it worked and changed nothing.
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinParamIdPreview, z.null())),
    annotations: { title: 'Look up LinkedIn facet id', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_sales_nav_param_id_lookup',
    description:
      'Sales Navigator facet-id typeahead: resolve one SN facet (type) into the opaque ids the SN search filters need. type is a node salesApiFacetTypeahead kind passed through verbatim; the seven text facets resolve query, the rest return their fixed / account-scoped list. Type → target filter member: TITLE → current_titles/past_titles; BING_GEO → locations/company_headquarters; INDUSTRY → industries; COMPANY_WITH_LIST → current_companies/past_companies; GROUP → groups; SCHOOL → schools; CONNECTION_OF → connections_of; ACCOUNT_LIST → account_lists (company search). Skip it for the static kinds (COMPANY_SIZE/FUNCTION/SENIORITY_V2/RELATIONSHIP/COMPANY_TYPE/TENURE/PROFILE_LANGUAGE): their full id sets are inlined in the search filter schemas. PERSONA/LEAD_LIST/LEAD_INTERACTIONS/SAVED_LEADS_AND_ACCOUNTS have no filters member yet. SN executor required.',
    toolClass: 'trivial',
    route: rt('sales-nav-param-id-lookup'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      type: SalesNavTypeaheadType,
      query: z.string().min(1).max(100).nullable().optional().describe('The typed term (text facets); ignored by static-enum / list facets.'),
      limit: z.number().int().min(1).max(25).optional().describe('Default 10.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinSalesNavParamIdPreview, z.null())),
    annotations: { title: 'Look up Sales Navigator facet id', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_search_recruiter_people',
    description:
      'One page of a LinkedIn Recruiter (talent) people search, by a structured filters object (the Recruiter facets: titles, skills, companies, locations, postal codes, industries, education, languages, seniority, function, company size and type, year sliders, network, open-to-work) OR by a pasted Recruiter search url. A Recruiter URL replays the search LinkedIn stored on the seat (searchHistoryId); every answer returns search_history_id and search_url, so page 2 on is addressed by the URL alone. 25 hits a page, page 1..40, a real total; rows carry recruiter_id (for send_linkedin_recruiter_message), headline, location, current position, can_send_inmail. Needs a Recruiter-seat executor with a live session (422 recruiter_required, 409 recruiter_reauth_required, 409 recruiter_acknowledgement_required: the holder confirms LinkedIn\'s page once); 429 recruiter_search_usage_limit is LinkedIn\'s per-seat throttle, wait a minute. Ids via scrape_linkedin_recruiter_param_id_lookup. One scraping-bucket slot per page.',
    toolClass: 'typical',
    route: rt('search-recruiter-people'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      url: searchUrl(PREFIX.recruiterPeople, ' The URL LinkedIn Recruiter shows after a search (/talent/search?...searchHistoryId=N...): it names the search by its searchHistoryId only, so a URL without one is refused (422) rather than run as a keywords-only search. Use the search_url a previous answer returned to page on.'),
      filters: RecruiterPeopleSearchFilters.nullable().optional(),
      page: z.number().int().min(1).max(40).optional().describe('LinkedIn Recruiter page number, default 1; 25 hits a page, 40 pages at most (1000 hits per search). Re-call with page + 1 while paging.has_more. On the url half OUR number wins over the start= in the URL.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinRecruiterPersonPreview, PageNumberPaging.describe('Page-numbered paging with LinkedIn Recruiter\'s own total; has_more is false at the 40-page ceiling even when total says more.'), {
      search_history_id: z.string().nullable().describe('The searchHistoryId LinkedIn Recruiter gave this search (the seat\'s "Recent searches" entry); null only when the wire returned none.'),
      search_url: z.string().nullable().describe('https://www.linkedin.com/talent/search?searchHistoryId=N&start=0: pass it as `url` (with page) to page on, or to re-run this exact search later, without re-sending the filters.'),
    })),
    annotations: { title: 'Scrape LinkedIn Recruiter people search', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_recruiter_param_id_lookup',
    description:
      'LinkedIn Recruiter facet-id typeahead: resolve one Recruiter search facet (type) for a typed query into the ids the scrape_linkedin_search_recruiter_people filters take (urn:li:ts_*:N; the lowercase language name for spoken_languages). A THIRD id space: neither the flagship nor the Sales Navigator lookup ids fit here. Eleven kinds, all text facets (query required); LinkedIn answers a fixed 10. Needs a Recruiter-seat executor. Costs a scraping-bucket slot per call.',
    toolClass: 'trivial',
    route: rt('recruiter-param-id-lookup'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      type: RecruiterTypeaheadType,
      query: z.string().min(1).max(100).describe('The typed term - required, every kind is a text facet.'),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), runResult(LinkedinSalesNavParamIdPreview.describe('Same shape as the Sales Navigator lookup rows: id is what the Recruiter filter takes; entity_urn the typeahead entity urn; headline the ISO country code for geo / zip, the organization urn for school; image_url the company logo.'), z.null())),
    annotations: { title: 'Look up LinkedIn Recruiter facet id', ...SCRAPE },
  },
  {
    ...base,
    name: 'scrape_linkedin_build_search_url',
    description:
      'Build the LinkedIn URL of a people or company search, regular or Sales Navigator, from that search\'s filters: send exactly ONE of people / sales_nav_people / companies / sales_nav_companies. Facet values take an id or plain text; each text is resolved by the search\'s own typeahead (the option labelled exactly so, else the first; a multi-word miss is retried by its first word), at most 10 lookups per call, each a paced scraping read (Sales Navigator ones need an SN seat). A text nothing matches is a 422 naming the closest options, except on Sales Navigator titles and companies, where it stays free text. Returns url (Sales Navigator in its ?query= form, the one imports read), filters in the exact shape the matching search tool takes, and resolved: per text, the id picked and the alternatives. All ids given: no LinkedIn call at all. Recruiter has no build: its URL comes from running scrape_linkedin_search_recruiter_people.',
    toolClass: 'complex',
    route: rt('build-search-url'),
    operation: 'action',
    envelope: 'action',
    availability: 'ga',
    dangerous: false,
    massAction: false,
    scheduleRequired: false,
    inputSchema: z.object({
      ...requestBase,
      people: PeopleBuildFilters.nullable().optional(),
      sales_nav_people: SalesNavPeopleBuildFilters.nullable().optional(),
      companies: CompanyBuildFilters.nullable().optional(),
      sales_nav_companies: SalesNavCompanyBuildFilters.nullable().optional(),
      ...usageMetaField,
    }),
    outputSchema: McpActionResponse(z.null(), z.object({
      url: z.string().describe('The search URL: open it, paste it into the matching search tool\'s url, or hand it to an import.'),
      filters: z.object({}).passthrough().describe('The filters in the exact shape the matching search tool takes as `filters`: texts replaced by the ids they resolved to.'),
      resolved: z.array(BuildResolvedValue).describe('One entry per text value that went through a typeahead, in filter order; empty when every value carried an id.'),
      data_requests: z.array(DataRequestJournalRow).describe('The kind="scrape" ledger rows of the typeahead lookups this call ran, one per distinct text; empty when nothing was resolved.'),
    }).passthrough()),
    annotations: { title: 'Build LinkedIn search URL', ...SCRAPE },
  },
];

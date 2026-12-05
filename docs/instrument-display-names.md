# Preferred instrument display names

The protected browser selects a preferred display name independently of the
immutable instrument mapping revision. This fixes first-observation ordering:
when an English name is projected first and a Japanese name appears later for
the same identifier, both views can show the observed Japanese name.

`preferredInstrumentNames` answers up to 500 distinct identifiers with at most
two bounded set-oriented queries. It considers only successful, currently
eligible, sealed identity observations and the exact identifier already
assigned to each security use.

The first query (`NAME_EVIDENCE_GATE_SQL`) reads each identifier's current
mapping and asks, by the identifier index of `identity_instrument_uses` (CORE
0119), whether any SBI Securities identity observation of any run uses it as a
`security`. An identifier without such a use, or with a manual mapping, cannot
get an observed name, so its answer is its mapping label. Only the marked
identifiers go to the second query (`PREFERRED_INSTRUMENT_NAMES_SQL`), which
walks `current_identity_observations`. That walk materializes the current
identity run of every published parse: on production D1 in December 2026 it
read about 1.2 million rows and took 1 to 2.4 seconds per call. Every organized
page ran it before 2026-12-05, a page of deposits or coins included. Three
balance reads in one 10-second window then left CORE D1 overloaded and the
reads failed with `catalogue_read_failed`. A page whose identifiers are all
currencies or exchange asset codes now runs only the first query. Identifier namespace and scope remain part of equality: matching
tickers in different markets do not share names. A manual mapping's label is
always authoritative. The selector does not follow manual targets to harvest
names from unrelated identifiers or replace the operator's chosen label.

The currently supported name-bearing source is SBI Securities. Candidate fields
follow its resolver's precedence: position `security_name`, then
`extra.securities.securitiesName`, then `extra.issueName`; transaction and
valuation candidates use the latter two. Empty or non-text extra fields are
ignored. Kana names rank before Han-only names; Han is eligible because this
source has Japanese-language context, not because Han script proves Japanese
for arbitrary providers. Ties use binary label ordering, observation kind, and
observation ID, so arrival order does not determine the preferred spelling.
Names beyond 512 characters are not used as automatic display candidates.

If no Japanese-script candidate is available, the current mapping label remains
visible. No translation or alias is invented. The returned selection includes a
reason and the contributing observation kind/ID for observed names. The API's
original observation fields, identifier code, acquisition provenance, raw
evidence, mapping label, and revision are preserved. This projection changes
neither account identity nor transaction/holding arithmetic.

Names are never evidence that two identifiers denote one instrument. The
cross-identifier candidate read compares identifier values only; equal names
without a shared ISIN, RIC or security code are at most a hint
([identity](identity.md#cross-identifier-instrument-candidates)).

Tests cover the late Japanese name, transaction/position/valuation origins,
market separation, manual decisions, superseded parses, deterministic choice,
and bounded requests. They also check that an identifier without name evidence
never reaches the second query, that the two queries answer exactly what the
second alone answers for every identifier, and that the first seeks the
identifier index instead of scanning. The existing
35,000-observation/6,000-parse fixture also executes the lookup and verifies a
single materialized candidate relation.

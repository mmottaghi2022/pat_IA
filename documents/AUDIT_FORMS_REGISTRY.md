# Auditing Documents & Statutory Forms — jurisdiction-annotated registry

**Owner:** `cons_acc` · **Version 1.1 · 2026-11-27** (v1.0 listed the documents; v1.1 annotates
every row with its jurisdiction and adds the Spain layer)
**Companion:** `documents/ACCOUNTING_DOCUMENTS_REGISTRY.md` · **Iran:** locked separate namespace `documents/iran/` (see its `README.md`) — research only, does not modify this registry; Farsi/RTL/Jalali version deferred.

---

## 0. Jurisdiction key — and the short answer

| Tag | Means | Where it binds |
|---|---|---|
| `US` | US federal law or US standards body (SEC, PCAOB, AICPA/ASB) | issuers, brokers, US-registered firms |
| `EU` | Directly applicable EU law (Regulation) or a Directive obligation | all member states; in Spain via transposition |
| `EU·ES` | EU obligation whose **operative instrument in Spain** is Spanish law | Spain |
| `ES` | Spain only — no US or EU equivalent | Spain |
| `INTL` | IAASB / IESBA standards (ISAs, ISQMs, Code) — no jurisdiction of their own; adopted by the EU, used directly in the US as clarified AU-C/AS | everywhere, through adoption |

**The short answer to "which is which"** — counts are of the 73 rows annotated in §2–§6
(a row can carry more than one tag; §7 carries the Spain-only documents as a block):

| Tag combination | Rows | What it means |
|---|---|---|
| `US` alone | **14** | pure US federal form/law: 10-K, 8-K, DEF 14A, PCAOB Forms 1/2/3/4/5, Form AP, Rule 3526, peer review, inspection, ICFR opinion, consent letter |
| `INTL·US` | **24** | the same document exists as an ISA/AU-C pair — engagement, planning, evidence, working papers |
| `EU·ES` | **13** | EU obligation whose operative text in Spain is the LAC / RD 2/2021 |
| `INTL·US·ES` | **5** | standard + Spanish practice (e.g. carta de manifestaciones, related parties) |
| `INTL·US·EU` | **5** | standard + both legal layers (engagement terms, independence, EQR, audit file) |
| `US·EU·ES` | **2** | the report itself and the sustainability opinion |
| `US·EU·ES·INTL` | **2** | audit report variants (four-name convergence) |
| `INTL·US·EU·ES` | **2** | all four names on one document (management representations, going concern) |
| `US·INTL` | **4** | ICFR/ITGC and SOC reporting |
| `ES` alone | **1** | the DA 11ª tax-report declaration — Spain only |
| `EU` alone | **0** | **no EU obligation reaches the auditor unmediated** — it is always either a national instrument (Spain: the LAC) or a standard |
| `INTL` alone | **1** | time budget and staffing (firm-internal quality management) |

That last line is the finding worth carrying away: **`EU` never appears alone.** A rule that says
"the EU requires X" is always shorthand for "the EU requires X, and in Spain the LAC says how".

**Nothing in v1.0 was Spain-specific.** Spain was invisible because the registry stopped at the
EU instrument. That was the gap this version closes.

### Verification status

| Marker | Meaning |
|---|---|
| ✔ | Read from the primary text during this session |
| ○ | Cited at article/section level, not re-read today |

Verified today ✔ (17 CFR via govinfo; BOE and ICAC reachable):

* **17 CFR 210.2-01…2-07** — including § 210.2-02 (report must be dated, manually signed, name
  the city and State, identify the FS, state the standards and any omitted procedures, state the
  opinion and the consistency opinion, identify exceptions) and § 210.2-06 (**7-year retention**)
* **17 CFR 229.304** — Reg S-K Item 304 (changes in accountants; former accountant's letter)
* **Ley 22/2015 (LAC), Art 5** — *"El informe de auditoría de las cuentas anuales es un documento
  mercantil"* with a minimum content list **(a)–(h)**, quoted in §6.1
* **LAC Art 36** — additional report to the Audit Committee, expressly *"de conformidad con lo
  establecido en el artículo 11 del Reglamento (UE) n.º 537/2014"* (this cross-reference confirms
  the EU article number used below)
* **LAC Art 37** — annual transparency report, expressly per *"el artículo 13 del Reglamento (UE)
  n.º 537/2014"*
* **ICAC** — structure confirmed: *Ley y Reglamento de Auditoría*, *Normas técnicas de auditoría y
  de control de calidad*, *Compendios NIA-ES y NIGC*, and **NIA-ES 570 (Revisada 2024)**

Not verifiable today: `eur-lex.europa.eu` / `publications.europa.eu` (bot challenge),
`pcaobus.org` (403), `iaasb.org` / `ifac.org` (unreachable). Everything from those hosts is ○.

---

## 1. Layer model

| Layer | Code | What it is | Jurisdiction owner |
|---|---|---|---|
| 0 | `AUD-ENG` | engagement & independence | standards (+ EU Reg. 537/2014 Art 4–6) |
| 1 | `AUD-PLAN` | strategy, risk, materiality | standards only |
| 2 | `AUD-EVID` | evidence, confirmations, representations | standards only |
| 3 | `AUD-REP` | the auditor's report and variants | **US law + EU law + ES law all prescribe content** |
| 4 | `AUD-REG` | filings: SEC/PCAOB forms · EU/ES statutory filings | pure law |
| 5 | `AUD-FILE` | assembly, retention, hold | US law (7 y) · ISA/ES national |

---

## 2. Layer 0 — engagement and independence

| ID | Document | J | Issuer → recipient | Required content | Source | V |
|---|---|---|---|---|---|---|
| AUD-ENG-01 | Audit engagement letter | `INTL·US·EU` | Auditor → TCWG | objective/scope; auditor vs management responsibilities; framework; inherent limitations; access; fee basis; communications; acknowledgement of the premise | ISA 210; AU-C 210; **Reg. 537/2014 Art 4** (written engagement terms) | ○ |
| AUD-ENG-02 | Group audit / component instructions | `INTL·US` | Group auditor → component auditor | scope, component materiality, deadlines, template pack, independence | ISA 600; AU-C 600 | ○ |
| AUD-ENG-03 | Independence declaration | `INTL·US·EU` | Staff/partner → firm; firm → audit committee | interests, employment, long association, fee dependency, non-audit services, conclusion | IESBA Code; § 210.2-01; PCAOB Rules 3520/3526; LAC arts 15–25 | ○ |
| AUD-ENG-04 | Pre-approval of non-audit services | `US·EU·ES` | Audit committee → auditor | service, fee, threat analysis, prohibited-services test | **Reg. 537/2014 Art 5**; SEC § 210.2-01(c)(7); PCAOB Rule 3524; LAC art 17–19 | ○ |
| AUD-ENG-05 | Appointment / re-appointment / rotation record | `US·EU·ES` | Shareholders/board (audit-committee proposal) | firm, tender, tenure, rotation clock | Reg. 537/2014 Arts 6, 8, 16–17; **LAC art 40**; Reg S-K Item 9(e) (US) | ○ |
| AUD-ENG-06 | Engagement acceptance / continuance file | `INTL·US` | Audit firm (internal) | client integrity, competence, ethics, predecessor | ISQM 1; AICPA QM 1000; ISA 220 | ○ |
| AUD-ENG-07 | Predecessor-auditor communication | `INTL·US` | Successor → predecessor | permission, access to files, matters affecting acceptance | IESBA 320; AU-C 210 | ○ |

## 3. Layer 1 — planning and risk (standards, no filing)

| ID | Document | J | Required content | Source | V |
|---|---|---|---|---|---|
| AUD-PLAN-01 | Audit strategy | `INTL·US` | scope, deadlines, communications, resources, supervision | ISA 300; AS 2101 | ○ |
| AUD-PLAN-02 | Audit plan | `INTL·US` | procedures per area, linked to assessed risks | ISA 300; AS 2101 | ○ |
| AUD-PLAN-03 | Materiality memorandum | `INTL·US` | overall + performance materiality, benchmark, revisions | ISA 320; AS 2105 | ○ |
| AUD-PLAN-04 | Risk assessment / understanding of the entity and IT | `INTL·US` | business, systems, ITGC, significant transaction classes, fraud factors | ISA 315 (Revised); AS 2110 | ○ |
| AUD-PLAN-05 | Fraud discussion memo | `INTL·US` | team discussion, incentives/opportunities, JE testing plan | ISA 240; AS 2401 | ○ |
| AUD-PLAN-06 | Laws and regulations file | `INTL·US` | identified laws, procedures, non-compliance | ISA 250; AS 2405 | ○ |
| AUD-PLAN-07 | Group audit pack | `INTL·US` | components, scoping, instructions, returns, consolidation review | ISA 600; AS 1201 | ○ |
| AUD-PLAN-08 | Experts / service organisations | `INTL·US` | competence, assumptions, SOC 1 + CUECs | ISA 620, 402; AS 1210, 2601 | ○ |
| AUD-PLAN-09 | Time budget and staffing | `INTL` | hours by grade, supervision | ISQM 1 | ○ |

## 4. Layer 2 — evidence documents

| ID | Document | J | Who | Required content | Source | V |
|---|---|---|---|---|---|---|
| AUD-EVID-01 | Bank confirmation | `INTL·US` | Auditor → bank | accounts, balances, loans, guarantees, restrictions | ISA 505; AU-C 505 | ○ |
| AUD-EVID-02 | AR / AP confirmation | `INTL·US` | Auditor → counterparty | balance, invoice detail, disputes, non-response follow-up | ISA 505; AU-C 505 | ○ |
| AUD-EVID-03 | Legal-letter / litigation inquiry | `INTL·US` | Auditor → counsel | litigation, unasserted claims, assessment, range | ISA 501; AU-C 501 | ○ |
| AUD-EVID-04 | Management representation letter | `INTL·US·ES` | Management → auditor | FS fair presentation, completeness, related parties, subsequent events, fraud, estimates, going concern; dated not earlier than the report | ISA 580; AU-C 580; AS 2805; *(ES: "carta de manifestaciones", NIA-ES 580)* | ○ |
| AUD-EVID-05 | Written representations from TCWG | `INTL·US` | TCWG → auditor | fraud knowledge, regulator communications, minutes | ISA 580; AS 2805 | ○ |
| AUD-EVID-06 | Going-concern assessment file | `INTL·US·ES` | Auditor | indicators, plans, cash-flow adequacy, disclosure | ISA 570; AS 2415; **NIA-ES 570 (Rev. 2024)** ✔ | ○ / ✔ |
| AUD-EVID-07 | Subsequent-events review file | `INTL·US` | Auditor | procedures to report date | ISA 560; AS 2810 | ○ |
| AUD-EVID-08 | Inventory count attendance record | `INTL·US` | Auditor | coverage %, test counts, cut-off, discrepancies | ISA 501 | ○ |
| AUD-EVID-09 | Related-party file | `INTL·US·ES` | Auditor | identification, disclosure, arm's length, TP interface | ISA 550; AS 2410; *ES: Modelo 232 data* | ○ |
| AUD-EVID-10 | Accounting-estimates memo | `INTL·US` | Auditor | method, assumptions, sensitivity, bias | ISA 540 (Revised); AS 2501 | ○ |
| AUD-EVID-11 | Journal-entry testing file | `INTL·US` | Auditor | population, selection, exceptions | ISA 240; AS 2401 | ○ |
| AUD-EVID-12 | ITGC / ICFR testing file | `US·INTL` | Auditor | ITGC results, application controls, severity | AS 2201; ISA 315 (IT) | ○ |
| AUD-EVID-13 | Sampling schedules | `INTL·US` | Auditor | stratification, sample size, evaluation | ISA 530; AU-C 530 | ○ |
| AUD-EVID-14 | Uncorrected-misstatement schedule | `INTL·US` | Auditor | each misstatement, effect, waived/corrected | ISA 450; AU-C 450 | ○ |
| AUD-EVID-15 | SOC 1 / SOC 2 report (received) | `US·INTL` | Service auditor → user entities | system description, objectives, tests, CUECs, period | SSAE 18 / AT-C 320; AT-C 205 | ○ |
| AUD-EVID-16 | Deficiency / management letter | `INTL·US` | Auditor → TCWG/management | deficiencies by severity, significant deficiencies, material weaknesses | ISA 265; AS 1305; AU-C 265 | ○ |
| AUD-EVID-17 | Required communications to TCWG | `INTL·US·ES` | Auditor → TCWG | plan/scope, findings, difficulties, qualitative aspects, disagreements, independence | ISA 260; AS 1301; **§ 210.2-07** ✔ (title) | ✔ / ○ |
| AUD-EVID-18 | Engagement quality review sign-off | `INTL·US·EU` | EQR reviewer → file | judgements, report wording, independence, conclusion | ISQM 2; AS 1220; Reg. 537/2014 (PIE quality review) | ○ |
| AUD-EVID-19 | Audit documentation file | `INTL·US·EU` | Engagement team | procedures, evidence, conclusions; assembly 45 d (PCAOB) / 60 d (ISA); retention 7 y (SEC) | AS 1215; ISA 230; AU-C 230; **§ 210.2-06** ✔ | ✔ / ○ |

## 5. Layer 3 — the auditor's report

Common element list across `US`, `EU`, `ES`, `INTL`: title · addressee · opinion + framework ·
basis for opinion (standards applied, independence) · going concern where relevant ·
management's responsibilities · auditor's responsibilities · signature · date · place.
The differences are the *mandatory extra sections*, which is where jurisdiction matters:

| ID | Report | J | Extra / distinctive content | Source | V |
|---|---|---|---|---|---|
| AUD-REP-01 | Unmodified auditor's report | `US·EU·ES·INTL` | base elements | ISA 700; AU-C 700; **AS 3101**; **§ 210.2-02** ✔; **LAC art 5** ✔ | ✔ / ○ |
| AUD-REP-02 | Key audit matters | `EU·ES` (mandatory for PIEs) · `US` (critical audit matters, AS 3101) | matter, why significant, how addressed | **ISA 701**; Reg. 537/2014 Art 10; AS 3101 (CAM) | ○ |
| AUD-REP-03 | Qualified / adverse / disclaimer | `US·EU·ES·INTL` | ES uses four modalities: *favorable · con salvedades · desfavorable · denegada* | ISA 705; AU-C 705; AS 3105; **LAC art 5.1.e** ✔ | ✔ / ○ |
| AUD-REP-04 | Emphasis of matter / other matter | `INTL·US·ES` | clear reference, where disclosed | ISA 706; AU-C 706; LAC art 5.1.e (last sentence) | ○ |
| AUD-REP-05 | Going-concern statement | `INTL·US·EU·ES` | material uncertainty, disclosure adequacy | ISA 570; AS 2415; Reg. 537/2014 Art 10; LAC art 5.1.e | ○ |
| AUD-REP-06 | Other information / management-report consistency | `INTL·US·EU·ES` | US: other information (AS 2710 / AU-C 720). EU/ES: opinion on the **management report** consistency and conformity | ISA 720; AS 2710; **LAC art 5.1.f** ✔; Dir. 2013/34/EU Art 34 | ✔ / ○ |
| AUD-REP-07 | ICFR opinion | `US` | effectiveness of internal control over financial reporting | **AS 2201**; § 210.2-02 (attestation reports) | ✔ (title) |
| AUD-REP-08 | Independence / no-prohibited-services declaration **inside the report** | `EU·ES` | declaration required in the audit report itself | **Reg. 537/2014 Art 10**; **LAC art 5.1.d** ✔ | ✔ (ES) / ○ (EU) |
| AUD-REP-09 | Additional report to the audit committee | `EU·ES` | materiality, significant risks, judgements, deficiencies, services | **Reg. 537/2014 Art 11**; **LAC art 36** ✔ | ✔ (ES cross-ref) |
| AUD-REP-10 | Auditor's consent letter | `US` | consent to use of the report in a registration statement | Securities Act § 7; Rule 436(g) | ○ |
| AUD-REP-11 | Comfort letter | `US·INTL` | negative assurance + agreed procedures | AU-C 920 | ○ |
| AUD-REP-12 | Interim FS review report | `INTL·US·EU` | scope is a review, conclusion, no opinion | ISRE 2410; AU-C 930; Transparency Dir. 2013/50/EU (half-year) | ○ |
| AUD-REP-13 | Special-purpose reports | `INTL·US` | framework, restriction on use | ISA 800/805/810; AU-C 800/805/810 | ○ |
| AUD-REP-14 | Compilation / preparation report | `US·INTL` | no assurance; basis and use restriction | AR-C 60/70/80/90; ISRS 4410 | ○ |
| AUD-REP-15 | Agreed-upon procedures report | `INTL·US` | procedures and factual findings only | ISRS 4400; AT-C 215 | ○ |
| AUD-REP-16 | Sustainability assurance report | `EU·ES` | limited (then reasonable) assurance on the ESRS/EINF statement | CSRD Dir. 2022/2464 Art 34; ISSA 5000; *(ES: Ley 11/2018 EINF until transposition)* | ○ |
| AUD-REP-17 | **Tax-report declaration inside the audit report** | `ES` | statement whether the entity was required to file the **tax report (DA 11ª LAC)** and whether it was published in the Registro Mercantil and on the website | **LAC art 5.1.g** ✔ | ✔ |

## 6. Layer 4 — filings

### 6.1 United States — the only form-numbered regime

| ID | Form / filing | J | Filed by | Content | Source | V |
|---|---|---|---|---|---|---|
| AUD-REG-US-01 | **10-K** | `US` | Issuer | audited FS, ICFR report, MD&A, Item 9, auditor consent exhibit | Exchange Act § 13; Reg S-X § 210.2-02 | ✔ (rule) |
| AUD-REG-US-02 | **8-K Item 4.01 + Item 304 letter** | `US` | Issuer + former auditor | change of accountant, disagreements, former auditor's letter (exhibit 16.1) | Reg S-K Item 304 | ✔ |
| AUD-REG-US-03 | **DEF 14A** | `US` | Issuer | audit-committee report, fees by category, pre-approval policy, ratification | Reg S-K Item 9(e), Item 14; Sch. 14A | ○ |
| AUD-REG-US-04 | **PCAOB Form 1** (registration) | `US` | Audit firm | ownership, practices, quality control, disciplinary history | SOX § 102 | ○ |
| AUD-REG-US-05 | **PCAOB Form 2** (annual report) | `US` | Registered firm | fees by client type, personnel, practices; amendments | PCAOB rules | ○ |
| AUD-REG-US-06 | **PCAOB Form 3** (special report) | `US` | Registered firm | reportable events | PCAOB rules | ○ |
| AUD-REG-US-07 | **PCAOB Form 4** (successor) | `US` | Registered firm | succession to a predecessor's registration | PCAOB rules | ○ |
| AUD-REG-US-08 | **PCAOB Form 5** (withdrawal) | `US` | Registered firm | withdrawal | PCAOB rules | ○ |
| AUD-REG-US-09 | **PCAOB Form AP** | `US` | Registered firm, per issuer audit | engagement partner name; other firms and hours | PCAOB Rule 3211 | ○ |
| AUD-REG-US-10 | Rule 3526 independence letter | `US` | Auditor → audit committee | written independence confirmation | PCAOB Rule 3526 | ○ |
| AUD-REG-US-11 | Peer review report | `US` | Reviewing firm → firm/state board | system of quality management conclusion | AICPA peer review; state licensing | ○ |
| AUD-REG-US-12 | PCAOB inspection report | `US` | PCAOB → firm | deficiencies, remediation | SOX § 104 | ○ |

### 6.2 European Union — content-level

| ID | Document | J | Issued/filed by | Content | Source | V |
|---|---|---|---|---|---|---|
| AUD-REG-EU-01 | Statutory audit report | `EU·ES` | Auditor → entity, filed with the accounts | opinion, basis, going concern, KAM (PIE), management-report statement, signature | **Dir. 2006/43/EC Art 28**; Reg. 537/2014 Art 10; in ES: **LAC art 5** ✔ | ✔ (ES) / ○ (EU) |
| AUD-REG-EU-02 | Transparency report | `EU·ES` | Audit firm auditing PIEs, on its website | ownership, network, governance, QC system, independence, rotation, CPD, fees | **Reg. 537/2014 Art 13**; in ES: **LAC art 37** ✔ | ✔ (ES cross-ref) |
| AUD-REG-EU-03 | Audit-firm registration file | `EU·ES` | Firm → competent authority | owners, partners, network, QC, education | Dir. 2006/43/EC (approval/registration); ES: ROAC / ICAC | ○ |
| AUD-REG-EU-04 | Public oversight / QA inspection report | `EU·ES` | Competent authority → firm | findings, remediation, sanctions | Dir. 2006/43/EC (oversight + quality assurance); ES: ICAC | ○ |
| AUD-REG-EU-05 | Audit-committee report | `EU·ES` | Entity's audit committee | how duties were discharged, appointment proposal, independence monitoring | **Reg. 537/2014 Art 6**; national company law | ○ |
| AUD-REG-EU-06 | Auditor's statement on dismissal/resignation | `EU·ES` | Auditor → authority/register | reasons, irregularities | Dir. 2006/43/EC; national law | ○ |
| AUD-REG-EU-07 | Additional report to the audit committee | `EU·ES` | Auditor → audit committee | see AUD-REP-09 | **Reg. 537/2014 Art 11**; **LAC art 36** ✔ | ✔ (ES) |
| AUD-REG-EU-08 | Sustainability assurance opinion | `EU·ES` | Auditor → entity | limited assurance on ESRS statement | CSRD Dir. 2022/2464 | ○ |
| AUD-REG-EU-09 | Cross-border audit notification | `EU·ES` | Firm → home/host authority | intention to audit abroad, registration evidence | Dir. 2006/43/EC; ES national | ○ |

## 7. Spain — the layer that was missing

Spain transposes the Directive through **Ley 22/2015 (LAC)** and develops it through
**RD 2/2021** (Reglamento). The EU **Regulation** (537/2014) applies directly, but Spanish law
repeats and extends it — so in Spain you apply **both**, and the Spanish text is binding on the
auditor.

### 7.1 The Spanish-only content (no US/EU equivalent) — `ES`

| ID | Document | Required content | Source | V |
|---|---|---|---|---|
| AUD-ES-04 | **Tax-report declaration in the audit report** | statement whether the entity was obliged to file the tax report of **DA 11ª LAC** in the prior year, and whether it published it in the **Registro Mercantil** and on its website | **LAC art 5.1.g** | ✔ |
| AUD-ES-05 | **Depósito de cuentas** (annual-accounts filing) | the approved accounts + **audit report** + management report + (where applicable) EINF, filed at the **Registro Mercantil** within the statutory window | Código de Comercio; Reglamento del Registro Mercantil | ○ |
| AUD-ES-06 | **Legalización de libros** | libro diario, libro de inventarios y cuentas anuales, libro de actas, libro registro de socios — presented for legalisation before the Registro Mercantil | Código de Comercio; RRM | ○ |
| AUD-ES-07 | **Formulación de cuentas + informe de gestión + EINF + IAGC + IAR** | board formulation; management report; non-financial information statement; corporate-governance report; directors' remuneration report | LSC (TRLSC); Ley 11/2018 (EINF); CNMV for listed | ○ |
| AUD-ES-08 | **Carta de encargo / carta de manifestaciones (NIA-ES)** | engagement letter and management representations in the NIA-ES form | NIA-ES 210 / 580 | ○ |
| AUD-ES-09 | **Informe de auditoría de cuentas consolidadas** | consolidated audit report under NOFCAC | LAC; RD 1159/2010 (NOFCAC) | ○ |

### 7.2 What is EU-in-Spain — `EU·ES`

| ID | Spanish instrument | EU source | Note | V |
|---|---|---|---|---|
| AUD-ES-01 | **Informe de auditoría de cuentas anuales** — *"documento mercantil"* with minimum content **(a)–(h)** | Dir. 2006/43/EC Art 28; Reg. 537/2014 Art 10 | Spain *adds* to the EU list: the DA 11ª tax declaration (g), the management-report opinion with EINF carve-outs (f), and four opinion modalities | ✔ |
| AUD-ES-02 | **Informe adicional a la Comisión de Auditoría** (PIEs) | **Reg. 537/2014 Art 11** | LAC art 36 states the content is that of Art 11; also delivered to supervisors on request | ✔ |
| AUD-ES-03 | **Informe anual de transparencia** | **Reg. 537/2014 Art 13** | LAC art 37 adds Spanish criteria on turnover disclosure per network | ✔ (cross-ref) |
| AUD-ES-10 | **ROAC registration / ICAC authorisation** | Dir. 2006/43/EC (approval) | Registro Oficial de Auditores de Cuentas | ○ |
| AUD-ES-11 | **ICAC quality-control inspection** | Dir. 2006/43/EC (QA) | ICAC's *control de calidad*; NIGC 1 | ○ |
| AUD-ES-12 | **NIA-ES / NIGC** (the standards actually applied) | ISAs adopted by the EU | ICAC publishes *Compendios NIA-ES y NIGC*; **NIA-ES 570 (Revisada 2024)** confirmed on icac.gob.es | ✔ (existence) |

### 7.3 The Spanish audit-report content list (LAC art 5.1, verified ✔)

The Spanish report must contain **at least**:

| § | Content |
|---|---|
| a | identification of the entity, the annual accounts audited, the financial-reporting framework applied, who commissioned the work and, where applicable, to whom it is addressed, **plus a reference that the accounts were formulated by the board** |
| b | general description of the scope, the **auditing standards** applied and any procedures that could not be applied because of limitations; the auditor's responsibility to express an opinion on the accounts as a whole |
| c | explanation that the audit was planned and performed to obtain **reasonable assurance** that the accounts are free from material misstatement, **including fraud**; the most significant risks, a summary of the responses and the essential observations |
| d | **declaration of independence** and that no services other than the audit were provided (LAC Title I, Chapter III, sections 1–2) |
| e | **technical opinion** — clear and precise — on whether the accounts give a **true and fair view** (*imagen fiel*); four modalities: **favorable · con salvedades · desfavorable · denegada**; all qualifications listed; significant uncertainties on **going concern**; emphasis-of-matter items |
| f | opinion on the **consistency of the management report** with the accounts and on its conformity with the applicable rules, identifying material misstatements; carve-outs for the **EINF** (only verifies inclusion) and for listed-company governance/remuneration information |
| g | **statement on the DA 11ª tax report**: whether the entity was required to file it, and whether it published it in the Registro Mercantil and on its website |
| h | **date and signature** of the auditor |

### 7.4 Spain: when an audit is mandatory (the trigger, not the form)

Accounts must be audited when the company exceeds **two of three** limits for **two consecutive
years**: total assets, net turnover, average employees (TRLSC art 263, as amended by Ley 22/2015;
verify current figures before relying on them ○). PIEs (*entidades de interés público*) carry the
extra obligations: audit committee, additional report, transparency report, rotation.

### 7.5 Spain: tax forms an audit will touch (owned by the accounting registry, listed here for completeness) ○

| Area | Spanish form |
|---|---|
| Corporate income tax | **Modelo 200** (annual), **202** (payments on account) |
| Related-party / TP | **Modelo 232** (operations with related parties and tax havens) |
| VAT | **303** (periodic), **390** (annual summary), **349** (intra-EU recapitulative/VIES), **347** (operations with third parties) |
| Withholding | **111/190** (employment/professional), **115/180** (rents), **123/193**, **216/296** (non-residents) |
| Census / foreign | **036** (census), **720** (assets abroad) |
| Real-time VAT | **SII** — *Suministro Inmediato de Información* (ledger books filed within 4 days) |
| Billing software | **Verifactu** (RD 1007/2023), **TicketBAI** (Basque Country) |
| E-invoicing | **Facturae/FACe** (public sector), **Ley 18/2022 (Crea y Crece)** B2B mandate (regulation pending) |

---

## 8. Jurisdiction matrix — the same obligation, three answers

| Obligation | US | EU | Spain |
|---|---|---|---|
| Audit report content | Reg S-X **§ 210.2-02** (dated, manually signed, city/State, standards, exceptions) | Dir. 2006/43/EC **Art 28** + Reg. 537/2014 **Art 10** | **LAC art 5.1 (a)–(h)** — adds independence declaration, management-report opinion, DA 11ª statement |
| Key/critical matters | **CAM** under AS 3101 (issuers) | **KAM** mandatory for PIEs | KAM via NIA-ES 701; KAM for PIEs |
| Additional report to audit committee | Not a legal instrument (communications under AS 1301 + Rule 3526) | **Reg. 537/2014 Art 11** | **LAC art 36** |
| Transparency report | None | **Reg. 537/2014 Art 13** | **LAC art 37** |
| Firm registration | **PCAOB Form 1** + annual Form 2 | National register (Dir. 2006/43/EC) | **ROAC** |
| Engagement partner identity | **Form AP** | In the report (PIE) | In the report (LAC art 5) |
| Retention | **7 years** (§ 210.2-06) | National (ISA 230 ≥ 5 y) | National |
| Working papers | No prescribed form (AS 1215) | No prescribed form (ISA 230 / NIA-ES 230) | NIA-ES 230 |
| Filing of the audit report | Part of **10-K** | Filed with the accounts | **Depósito de cuentas**, Registro Mercantil |

---

## 9. Verification backlog

| Item | Status | Close by |
|---|---|---|
| Reg S-X §§ 210.2-01…2-07, Reg S-K Item 304 | ✔ done | — |
| LAC 22/2015 arts 5, 36, 37 | ✔ done | — |
| ICAC / NIA-ES programme | ✔ existence confirmed | icac.gob.es (compendios) |
| EU articles (Dir. 28; Reg. 4, 5, 6, 10, 11, 13) | ○ — but 11 and 13 are confirmed *by* LAC arts 36/37 | EUR-Lex (unreachable today) |
| PCAOB form numbers, AS numbers | ○ | pcaobus.org (403 today) |
| ISA paragraph-level element lists | ○ | IAASB handbook (licensed) |
| AU-C section titles | ○ | AICPA reSOURCE |
| RD 2/2021 BOE reference | ○ (title known, BOE id not confirmed) | boe.es search |
| TRLSC art 263 thresholds | ○ | BOE consolidated TRLSC |
| National report forms DE/FR/IT | ○ | per-country templates |

---

*End of v1.1. Owner: `cons_acc`. Jurisdiction tags are the point of this version: `ES` rows are
the five documents that exist **only** because Spain legislated them, and `EU·ES` rows are EU
obligations whose operative text in Spain is the LAC. Anything marked ○ must not become a
validation rule without a fresh read.*

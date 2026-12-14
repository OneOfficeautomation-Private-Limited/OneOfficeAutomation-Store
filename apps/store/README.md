# Store portal (store.oneofficeautomation.com)

Templates (agent bundles) and toolkits (signed jars) for One CommandCenter, published by ONEOFFICEAUTOMATION and by
partners a reviewer approves. Phase 1 is free items only; paid items wait for decisions D21 and D22. Node (Express 5) on
MySQL 8 on the server, SQLite for tests and local runs, on the shared core in `packages/portal-core` (the same accounts,
roles, settings, lists, mail texts and audit log as the support portal). Pages are plain HTML with no scripts.

## Who does what

| Person | Can |
|---|---|
| Anyone | Browse and search, open item pages and version history, read the publisher pages |
| Member (anyone with an account; no approval) | Download (each download is recorded), rate and review an item they downloaded, report an item, apply to publish |
| Publisher (a member of an approved publisher) | List items, add screenshots, upload versions, send them for review, reply to ratings, withdraw an item, manage the publisher's members and signing key |
| Company store admin (a member of a customer company) | Choose whether the company's people download any item or only approved ones, and approve items for the company (**My company's items**) |
| Store reviewer | Approve or refuse publishers (giving a tier), do the technical, content and security reviews of versions, handle reports, hide a review that breaks the rules, withdraw or restore items, publish the signed template catalogue |
| Technical, Content, Security reviewer | Do only that review of a version; the security reviewer also hears when the daily check suspends an item |
| Store manager | Approve publishers and change their tier, give the final approval of reviewed versions, keep the lists and the catalogue, read the audit log |
| Store auditor | Read the audit log |
| Administrator | Everything, including people and their roles, settings, lists, roles and the audit log |

Roles and their permissions can be changed under **Setup > Roles and permissions**; people get roles under
**Setup > People and their roles**.

## Parts

| Part | What it does |
|---|---|
| Accounts and sign-in | E-mail and password, Google, GitHub; an account is active once its e-mail address is confirmed |
| People | Find people, give or take roles, switch an account off or on, invite staff |
| Publishers | Apply with a publisher id (names the toolkit signing key, cannot change); a reviewer approves or refuses; members and owners; the public key from `ooa toolkit keygen`, served at `/publishers/<id>/key.pub` |
| Templates and toolkits | Browse (search, kind, category, "works with version", newest / most downloaded), item page, listing, screenshots (PNG, JPEG, WebP, checked by their first bytes), versions; categories and licences are editable lists |
| Review and catalogue | Review queue, version review with the automatic checks and a checklist, reports, withdraw and restore, the signed template catalogue, `/catalogue/toolkits.json` |
| Administration | Settings, lists, roles, mail texts and outbox, audit log |

## From upload to live (store phase 1)

1. **Publisher.** A reviewer approves a publisher with a **tier**: ONEOFFICEAUTOMATION (first party), Certified partner,
   Technology vendor, Customer, Community developer, Private publisher. Only the tiers in the setting `store.open_tiers`
   can be given (first party and certified partners at launch); `publishers.tier` changes it later.
   A **private publisher** belongs to one customer organisation, chosen when it is approved: its items are seen,
   reported and downloaded only by that organisation's people (and the store's staff), never appear in the public
   catalogue, and carry a "Your company only" badge. Private is open by default; a tier change cannot make a
   publisher private or public.
   A customer company's **store admin** (role Company store admin) can set the company to "Approved items only": its
   people then download only the items the admin approved and the company's own private items. Staff are never limited.
2. **Listing.** Name, area and the **category axes** (core, apps, industry, region and law: lists under Setup > Lists),
   and **what it needs**: the hosts it calls, the data it uses, and where its source code is.
3. **Automatic checks** (below). They also list the web addresses in the file; one the listing does not declare stops
   the version being sent for review.
4. **Lane.** When sent, the version gets a **risk score** from the tier, the kind, the warnings, risky steps (patterns
   in the list "Risky steps", like `*/delete*`) and whether the source is given (`src/lib/trust.mjs`):
   | Lane | When | Needs |
   |---|---|---|
   | Fast | an update with no new hosts, its source given, score under 25 | technical review, one approval |
   | Standard | the rest | technical and content reviews, one approval |
   | Deep | score 50 or more; the source must be given | technical, content and security reviews, two approvals |
   Customer and community publishers never take the Fast lane, and a community developer's first version of an item
   takes the Deep lane. Those tiers open when `store.open_tiers` lists them.
5. **Reviews.** Each with its own checklist (lists `review_checklist`, `review_checklist_content`,
   `review_checklist_security`); "Changes needed" sends the version back with a note.
6. **Final approval** (`items.approve`). Rules in `src/lib/stages.mjs`: nobody reviews or approves an item of a publisher
   they belong to; whoever approves did not review it (`store.two_person_rule`, on); Deep needs two different approvers.
   With the verification services set up (below), final approval also waits for the build and the test run, and a
   failed one holds it up (`store.verify_required`, on).
7. **Live,** with a **trust card** on the item page: tier, checks, reviews and lane, hosts, risky steps or signature,
   source, last check, and once verified "Built from source" and "Tested on"; the summary shows as "In plain words".
   The publisher's **reputation** badges show beside its tier: *Updates regularly* (two or more approved versions in
   the last year, the latest within 120 days), *Replies quickly* (most written reviews answered, half within 3 days) and
   *Certified developer* (set by the store under the publisher's review page, `publishers.tier`).
8. **Daily check** (`store.rescan`, on): the file of every live item's current version is read and checked again; one
   that now fails (a changed file, a replaced publisher key, a new rule) takes its item out at once, tells the publisher
   and the security reviewers, and is logged.

## Update channels and Compare

Each version is uploaded as **Stable** or **Preview**. The highest approved Stable version is the current one (with
none, the highest Preview); a newer approved Preview is offered beside it ("Try preview"). Every approved version keeps
its own download link under What's new, so a company can stay on (pin) the version it tested. **Compare**
(`/items/SLUG/compare?from=A&to=B`, linked from What's new and the review page) lists what changed between two
versions from the checks: agents added, removed or changed, steps, toolkits, hosts, libraries and the product version it
needs; new risky steps are called out.

## Collections

Staff with `catalogue.manage` put items that go together into a **collection** (Setup > Collections), such as month-end
close, and publish it. Anyone sees published collections under Browse > Collections; each person sees only the items
they may see. **Download all** gives one zip with the current version of each item they may download and a
`CONTENTS.txt` listing them; each file counts as a download of its item.

## Automatic checks on every upload

- **Template** (the `.json` that Export gives in the product, on Build > Agents, Public tab): format and version, every
  agent's SHA-256 and the bundle checksum (so a hand-edited file fails), every agent readable, no value typed in under a
  secret-looking name (password, token, api key, ...; a `$variable` or a vault credential is fine), no secret-looking
  variable with a default, at most 200 agents, toolkits used. The virus scan runs on the file when `files.clamd` is set.
- **Toolkit** (the jar from `ooa toolkit sign`): a readable zip without unsafe paths, `META-INF/ooa-toolkit.json` present,
  the class in the jar, signed as this publisher, and the Ed25519 signature checks out with the publisher's registered
  key. The product checks the signature again when the jar is installed.

A version with an error stays a draft and cannot be sent for review. Warnings go to the reviewer.

## Verification services

Three checks the store hands to outside services while a version is in review (`src/lib/verify.mjs`,
`src/modules/verify.mjs`). Each is off until its service is named in the server's settings file, so an installation
without them works as before; the services never run on the web server.

| Check | Service | For | What comes back |
|-------|---------|-----|-----------------|
| Built from source | runner (`STORE_RUNNER_URL`, `STORE_RUNNER_TOKEN`) | toolkits whose listing gives the source code | passed when the jar built from the source matches the upload |
| Test matrix | runner | templates and toolkits | per product version: imported and run in a sandbox, passed or failed |
| Plain-language summary | summary (`STORE_SUMMARY_URL`, `STORE_SUMMARY_TOKEN`) | templates and toolkits | a short account of what it does and what it touches, for the reviewer and then the item page |

The job `verify` (every minute) queues the checks each version in review needs, sends them, and reads the answers.
Reviewers see them on the review page (card "Verification") and can run one again. Settings (Setup > Settings, Store):
`store.verify_build`, `store.verify_tests`, `store.verify_summary` (each on; nothing runs without its service),
`store.test_products` (product versions to test on, besides the version's own minimum) and `store.verify_required`.

The protocol, the same for both services (a bearer token in `Authorization`):

```
POST {url}/jobs        { kind: build | tests | summary, item: { slug, name, kind, summary, description, source_url,
                         declared_hosts, declared_data }, version: { version, sha256, min_product, notes, manifest },
                         products: [ "0.3.0", ... ], file: { name, base64 } }        ->  { id }
GET  {url}/jobs/{id}   ->  { status: running | passed | failed | error, detail, log_url,
                             results: [ { product, status, note } ],                  (tests)
                             summary, does: [ ... ], touches: [ ... ] }               (summary)
```

A service that does not answer is tried again each minute; after five tries the check shows "Could not run". The file
goes to the services, private items' files included, so they run on machines the company controls or under a contract
that covers that data.

## The template catalogue for the product

The product lists templates from a signed file (`templates.json`, format `ooa-templates-1`) and checks it with the
ONEOFFICEAUTOMATION public key, so the store never holds the private key:

1. **Review > Signed template catalogue > Download folder**: the approved current version of every live template, one
   folder each, in the layout `ooa release templates` reads.
2. On the vendor PC: `ooa release templates --dir FOLDER --key "%USERPROFILE%\OOA License Keys\private.key" --out templates.json`.
3. Upload `templates.json` there. The store checks the signature and that every template matches its approved version,
   then serves it unchanged at `/catalogue/templates.json` (point the product's **Template catalogue** setting at it).

After a template is approved, withdrawn or put back, the page says the catalogue needs signing again. The catalogue is
public (the product fetches it without signing in), so the approved templates in it can be read without an account,
while downloads from the site need one. Toolkits are listed, unsigned, at `/catalogue/toolkits.json`; each jar carries
its own signature.

## Run it locally

Node 22.13 or later (for `node:sqlite`; the server runs Node 20.6 or later with MySQL).

```
npm install                                   # once, at the repository root
npm run seed:sample --workspace apps/store    # sample people, publishers and items; sign-ins in apps/store/data/sample-logins.txt
npm start --workspace apps/store              # http://localhost:3102
npm test --workspace apps/store
```

Settings come from the environment (`src/config.mjs`): `STORE_BASE_URL`, `STORE_PORT` (3102), `STORE_DATA_DIR`,
`STORE_SETUP_TOKEN` (24+ characters: creates the first administrator at `/setup`), `DB_DIALECT=mysql` with `DB_HOST`,
`DB_PORT`, `DB_NAME` (`ooa_store`), `DB_USER`, `DB_PASSWORD`, `SMTP_URL`, `MAIL_FROM`, `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`, `STORE_RUNNER_URL` / `STORE_RUNNER_TOKEN` and
`STORE_SUMMARY_URL` / `STORE_SUMMARY_TOKEN` (verification services, above), and `VENDOR_PUBLIC_KEY` (built in; only if
the vendor key is ever replaced). Server setup: `docs/SETUP.md`.

Single sign-on with oneofficeautomation.com (`SSO=on` and the `SSO_*` values, see `packages/portal-core/docs/SSO.md`):

| Switch | What it does |
|---|---|
| `SSO_OPEN=on` | Anyone with a oneofficeautomation.com account may open the store without approval (the store is open: set it on). Signed out, the store offers Register, Customer or partner sign in, and Employee sign in |
| `SSO_STAFF_ONLY_ADMIN` | `on`: the staff screens (`/admin…`) open only after an employee sign-in (two steps, account marked staff). Keep it `off` until .com marks staff accounts |
| `PERMISSIONS_FROM_COM` | `on`: every 15 minutes the permission table goes to .com and comes back from its Admin screen. Keep it `off` until .com has the endpoint |
| `PORTAL_FRAME=off` | Brings back the old header and footer instead of the shared frame |

## Later

- Phase 2, left: the build runner and the summary service themselves (where they run is the owner's decision), and
  opening the customer and community tiers (`store.open_tiers`); the product's Get from Store following a company's
  approved items and the Preview channel.
- Phase 3: paid items (pricing, Razorpay Route, ledger, GST invoices, payouts, promotions), as decided on 13 Dec 2026.

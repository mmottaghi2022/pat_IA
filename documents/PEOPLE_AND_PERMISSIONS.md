# People, roles and permissions

**Status:** implemented. Declared in the product, enforced by the kernel, audited append-only.
Replaces the two places a permission used to live: a seed script and an environment variable.

---

## 1. What was missing, and why it mattered

The kernel has enforced scopes since Debug_1 K3/N8: every write tool declares a scope, a tool with
none is denied, and identity is resolved from `persons` rather than from the request. What was
*not* there was any way to **declare** a person, a role or a permission:

| Before | Consequence |
|---|---|
| `persons.role` — one string, written by `scripts/seed-org-mail.js` and `set-credential.js` | a role could not be seen or changed without a database console |
| `KERNEL_SCOPE_GRANTS` — an environment variable | a permission could not be granted without editing `.env` and restarting, and nothing recorded who decided |
| no UI | the main page did not say who was signed in, let alone what they may do |

The user's instruction was blunt and correct: *"the user interface and role declaration is missed —
we must be able to declare the user related and permissions."*

---

## 2. The model, in the order the screen shows it

```
security_scopes   the permission vocabulary — one row per scope a tool may require
security_roles    the roles that exist
role_scopes       role → permission   (the matrix)
persons           who exists, with one role
person_scopes     an extra permission for ONE person, with the reason and who gave it
security_audit    append-only: who declared whom, who granted what, and why
```

Ten permissions are seeded: `accounting`, `finance`, `hil`, `procurement`, `warehouse`,
`production`, `operations`, `ceo`, `vendor`, `admin`. `admin` is the permission that lets you
declare people and permissions — the one that can hand out the others.

Ten roles are seeded, each holding its own permission (exactly what the kernel enforced before:
scope `accounting` ⇒ role `accounting`), except the **operator**, which holds all ten. The owner's
rule — *the admin account has full authority* — is now ten visible rows rather than a deployment
variable, and it can be reduced, extended and audited like anything else.

### Effective permissions are three sources, reported separately

```
role            what the role holds                       (declared in the product)
person          extra grants to this one person           (declared in the product, with a reason)
deployment      KERNEL_SCOPE_GRANTS                       (bootstrap; shown as "deployment")
```

The screen shows the two declared sources apart from the deployment grant, because a permission
that comes from an environment variable is not a declaration and must not look like one. The
kernel and the screen read the deployment grants from the same place — they used to parse the
environment separately, which is how a screen can report a grant the checker does not have.

---

## 3. What the screen does

**Header** — who is signed in, their role and how many permissions they hold (hover for the list).
The People entry in the navigation appears only for somebody holding `admin`: a link that answers
403 is a worse answer than no link.

**People** — one row per person: name, address, role (a select, so a move is one click), effective
permissions with `+ extra` and `+ deployment` called out, whether they can sign in, live sessions,
and actions: *permissions* (a checkbox panel for extra grants, with a required reason), *PIN*, and
*deactivate* / *reactivate*.

**Declare a person** — name, address, role, an optional PIN, optional extra permissions.

**Roles and their permissions** — the matrix, as chips: click a chip to revoke, pick `+ grant…` to
add. Creating a role is an API call (`POST /api/security/roles`); the screen lists what exists.

**Declaration log** — the last actions, newest first: `person.declared`, `person.role_changed`,
`person.scopes_set`, `person.credential_set`, `person.deactivated`, `role.scope_granted`,
`role.scope_revoked`, `role.declared`, each with the actor and the subject.

### The four guards

| Guard | Behaviour |
|---|---|
| **No lockout** | the last active person holding `admin` cannot be deactivated, moved to a role without it, or stripped of a grant that carries it — and the operator *role* cannot lose the `admin` scope, because that would strand every operator at once |
| **No invention** | an undeclared role or permission is refused; a typo cannot create power |
| **No self-service escalation** | every write needs the `admin` scope, so the only path to a permission is a person who already holds the power to grant it |
| **No silent change** | every write appends to `security_audit`, which refuses `UPDATE` and `DELETE`; a permission change without a reason is refused outright |

### Changing authority changes sessions

A role change, a deactivation or a new PIN revokes that person's live sessions. Authority that
takes effect at the next login is authority that stays in force after it should have stopped.

---

## 4. Three defects this work found in its own code

Both are worth recording, because both are the kind that pass a casual look:

1. **The browser check passed on an error message.** It declared `Browser Check 123456`, the name
   rule refused the digits, and the assertion `body.innerText.includes(personName)` was satisfied by
   the rejection text (`"Browser Check 123456" is not a usable name`). The check now asserts on a
   **table row** and fails if an error notice is present. The name rule now accepts digits
   (`Level 3 Operator` is a person), which is what it should have done.
2. **A deactivated person was still an actor.** `authority.resolve` read `name, role` and ignored
   `is_active`, so a caller naming a deactivated person resolved as them. Deactivation revoked the
   sessions, which hid it — until a token outlived the revoke. `resolve` now returns
   `identified: false, source: "deactivated-person"`.
3. **A wrong dependency list unmounted a panel.** Adding `showInactive` to the People screen's
   `useEffect` matched the *first* `useEffect(load, [])` in the file — the Jurisdiction panel's — so
   that panel referenced a state variable from another component and threw on mount, which
   unmounted the whole React tree. The browser check found it (the panel simply never appeared).
   The check now visits **every** panel in turn and asserts the shell survives, because a check that
   visits two screens misses a third one that throws.

---

## 5. API

Reads and writes need the `admin` scope. The vocabulary is readable by anyone signed in, because
the shell needs it to render.

```
GET    /api/security/vocabulary          scopes + roles, for the shell
GET    /api/people                       people with effective permissions and sources
GET    /api/people/audit?limit=           the declaration log
POST   /api/people                       declare { name, role, email?, pin?, scopes?, reason? }
PATCH  /api/people/:id                   { role } or { active: false|true }
PUT    /api/people/:id/scopes            { scopes: [...], reason }
POST   /api/people/:id/pin               { pin }
POST   /api/security/roles               declare { role, label, scopes? }
PUT    /api/security/roles/:role/scopes  { scope, granted, reason }
GET    /api/session                      who am I + permissions.sources.{declared,deployment}
```

Kernel tools, so the assistant can report and file the same changes:
`list_people` (read), `declare_person`, `set_person_role`, `grant_person_permission` (write, scope
`admin`).

A PIN is never returned by any endpoint: the record says whether a credential exists, never what it
is, and the hash stays in `persons.credential_hash` (`scrypt$…`).

---

## 6. Verification

```bash
node --test tests/people-permissions.test.js      # 12 tests: model, guards, kernel effect
npm run browser:check                             # 26 assertions, People screen driven by clicks
node --test tests/kernel-scope.test.js            # the pre-existing scope contract still holds
```

`tests/people-permissions.test.js` covers: seeded vocabulary and roles; a declared person signing
in and holding their role's permissions; the operator holding all ten; refusals for an unknown
role, permission, address and weak PIN; a grant changing what `authority.check` allows on the next
check and its revocation changing it back; a role change killing live sessions; a PIN change
killing them; deactivation making the person unidentifiable; all four last-admin paths; a declared
role moving a person into it; the append-only log; deployment grants staying additive and separate;
the credential hash never leaving the database; and a database that predates the declaration tables
degrading to the previous behaviour instead of denying every tool.

---

## 7. What this does not do

* **No password policy, no MFA.** A PIN plus scrypt plus login lockout is the proportionate control
  for a single-machine deployment, and the credential model is unchanged.
* **No per-object ACLs.** Permissions are coarse capabilities (`hil`), not row-level grants; the
  ledger and the documents carry their own authority checks.
* **No external identity provider.** A person is a row here, not a claim from an IdP.
* **One role per person.** Extra permissions cover the exception; a second role would need a
  precedence rule, and inventing one without a case for it would be guessing.

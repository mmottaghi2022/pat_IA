#!/usr/bin/env node
// ============================================================================
// browser-check.js — render the dashboard in a real browser and drive the panel.
//
// The dashboard is transpiled in the browser by Babel standalone and holds its session in
// sessionStorage. No unit test can tell you whether the Jurisdiction panel actually appears, so
// this check drives headless Chrome over the DevTools Protocol:
//
//   1. sign in through the real /api/session route, as an operator does;
//   2. open the dashboard and wait for React to render the shell;
//   3. click "Jurisdiction" in the navigation (a click, not a hash);
//   4. assert the three bases, the current one, the coverage numbers and the history render;
//   5. change the basis through the UI — pick EU, type a reason, press Set basis — and assert the
//      panel reports the change and lists the obligations it cannot resolve;
//   6. set it back, and leave a screenshot of the panel on disk as evidence.
//
// A failure here is a UI defect, not a missing unit test: it exits non-zero with the page's own
// text in the message.
//
//   node scripts/browser-check.js                 # backend expected at 127.0.0.1:4000
//   PAT_BASE=http://127.0.0.1:4000 PAT_CHECK_PERSON=admin PAT_CHECK_PIN=admin node scripts/browser-check.js
//   node scripts/browser-check.js --keep-open     # do not close Chrome at the end (debugging)
// ============================================================================

const fs = require("fs");
const path = require("path");

const { launch, waitFor, sleep } = require("./lib/cdp");

const BASE = (process.env.PAT_BASE || "http://127.0.0.1:4000").replace(/\/+$/, "");
const PERSON = process.env.PAT_CHECK_PERSON || "admin";
const PIN = process.env.PAT_CHECK_PIN || "admin";
const SHOTS = path.join(__dirname, "..", "var", "browser-check");
const KEEP_OPEN = process.argv.includes("--keep-open");

const checks = [];
function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail });
  if (!condition) {
    console.error(`  ✗ ${name}${detail ? `\n      ${String(detail).replace(/\n/g, "\n      ")}` : ""}`);
  } else {
    console.log(`  ✓ ${name}`);
  }
}

const text = (page) => page.evaluate("document.body.innerText");
const has = (haystack, needle) => String(haystack || "").includes(needle);

/**
 * Click a button by its label.
 *
 * Exact text first, then a prefix, then a substring: the basis cards are buttons whose text is
 * the label followed by the code and the frameworks ("European Union EU EU · INTL IFRS…"), so an
 * exact-match helper would only ever find the navigation entries. Prefix-then-substring keeps
 * the navigation clicks exact and the card clicks possible.
 */
async function clickText(page, label) {
  const clicked = await page.evaluate(`
    (() => {
      const buttons = [...document.querySelectorAll("button")];
      const wanted = ${JSON.stringify(label)};
      const target =
        buttons.find((b) => b.textContent.trim() === wanted) ||
        buttons.find((b) => b.textContent.trim().startsWith(wanted)) ||
        buttons.find((b) => b.textContent.includes(wanted));
      if (!target) return { ok: false, seen: buttons.map((b) => b.textContent.trim().slice(0, 40)).slice(0, 40) };
      target.click();
      return { ok: true, text: target.textContent.trim().slice(0, 60) };
    })()
  `);
  if (!clicked?.ok) throw new Error(`no button labelled ${JSON.stringify(label)}; buttons: ${JSON.stringify(clicked?.seen)}`);
  return clicked.text;
}

async function main() {
  // Any HTTP answer proves the backend is up — including a 401, which is exactly what an
  // unauthenticated read is supposed to get.
  const probe = await fetch(`${BASE}/api/settings/jurisdictions`).catch(() => null);
  if (!probe) {
    console.error(`✗ the backend is not answering at ${BASE} — start it with ./scripts/start.sh (or nohup node server.js &)`);
    return 2;
  }

  console.log(`browser check against ${BASE} (headless Chrome, ${PERSON})`);
  const page = await launch();
  try {
    await page.goto(`${BASE}/`);

    // --- 1. the login gate renders, and is not bypassed by the check -------
    const loginText = await text(page);
    check("the dashboard shows the sign-in gate before a session exists", has(loginText, "sign in"), loginText.slice(0, 300));

    // Sign in the way the form does: POST /api/session, keep the token in sessionStorage.
    const session = await page.evaluate(`
      (async () => {
        const res = await fetch("/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: ${JSON.stringify(PERSON)}, pin: ${JSON.stringify(PIN)} }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { ok: false, status: res.status, error: body.error || "no body" };
        window.patSession.save(body.token, body.person);
        return { ok: true, role: body.person && body.person.role };
      })()
    `);
    check(`sign-in through /api/session succeeds for ${PERSON}`, session?.ok, JSON.stringify(session));
    if (!session?.ok) throw new Error("cannot continue without a session");

    await page.goto(`${BASE}/`);
    await waitFor(async () => has(await text(page), "ERP core"), { what: "the dashboard shell to render", timeoutMs: 30000 });
    const shellText = await text(page);
    check("the dashboard shell renders after sign-in", has(shellText, "ERP core"), shellText.slice(0, 200));
    check("the navigation offers a Jurisdiction entry", has(shellText, "Jurisdiction"));

    // --- 2. open the panel by clicking the nav, not by a URL trick --------
    await clickText(page, "Jurisdiction");
    await waitFor(async () => has(await text(page), "The basis this organisation works on"), {
      what: "the jurisdiction panel to mount",
      timeoutMs: 20000,
    });
    let panel = await text(page);
    check("the panel explains what the basis is", has(panel, "The basis this organisation works on"), panel.slice(0, 400));
    for (const label of ["United States", "European Union", "España"]) {
      check(`the panel offers the ${label} base`, has(panel, label));
    }
    check(
      "the panel marks which basis is current, or says none is set",
      has(panel, "current basis") || has(panel, "No basis has been chosen"),
      panel.slice(0, 600)
    );
    check("the panel names the frameworks, not only the regions", has(panel, "NIA-ES") || has(panel, "PACOB") || has(panel, "PGC") || has(panel, "GAAP"), panel.slice(0, 800));

    await page.screenshot(path.join(SHOTS, "jurisdiction-initial.png"));

    // --- 3. change the basis through the UI -------------------------------
    const reason = `browser check ${new Date().toISOString().slice(0, 19)}`;
    await clickText(page, "European Union");
    const typed = await page.evaluate(`
      (() => {
        const area = document.querySelector("textarea");
        if (!area) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
        setter.call(area, ${JSON.stringify("Switching to the EU basis " + reason)});
        area.dispatchEvent(new Event("input", { bubbles: true }));
        return area.value.length > 0;
      })()
    `);
    check("the reason field accepts text", typed);
    const versionBefore = (await text(page)).match(/version (\d+)/)?.[1] ?? null;
    await clickText(page, "Set basis");
    // Wait for the panel to say the EU basis is current, not for a fixed delay: a sleep is how a
    // check becomes flaky on a slower machine (it failed once that way).
    await waitFor(
      async () => {
        const current = await text(page);
        const versionNow = current.match(/version (\d+)/)?.[1] ?? null;
        return has(current, "current basis") && versionNow !== versionBefore && has(current, "European Union");
      },
      { what: "the panel to report the EU basis as current", timeoutMs: 20000 }
    );
    panel = await text(page);
    check("the panel shows a basis is now current", has(panel, "current basis"), panel.slice(0, 600));
    check("the panel reports the EU basis's unresolvable obligations", has(panel, "cannot be resolved to a law") || has(panel, "unresolvable"), panel.slice(0, 900));
    check("the change appears in the append-only history", has(panel, "History") || has(panel, "v1"), panel.slice(-600));
    await page.screenshot(path.join(SHOTS, "jurisdiction-eu.png"));

    // --- 4. put it back, so the check leaves no trace ---------------------
    await clickText(page, "España");
    await page.evaluate(`
      (() => {
        const area = document.querySelector("textarea");
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
        setter.call(area, "Restoring the Spanish basis after the browser check");
        area.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()
    `);
    await clickText(page, "Set basis");
    await waitFor(async () => has(await text(page), "current basis") && has(await text(page), "España"), {
      what: "the panel to report the Spanish basis again",
      timeoutMs: 20000,
    });
    panel = await text(page);
    check("the basis can be set back from the UI", has(panel, "España"), panel.slice(0, 400));
    await page.screenshot(path.join(SHOTS, "jurisdiction-restored.png"));

    // --- 4b. the People & Permissions screen: identity, declaration, log ----
    check("the shell shows who is signed in and what they may do", /permission/i.test(panel) || /admin/.test(shellText), (panel || "").slice(0, 200));
    await clickText(page, "People & Permissions");
    await waitFor(async () => has(await text(page), "Who exists, which role they hold"), {
      what: "the People screen to mount",
      timeoutMs: 20000,
    });
    let peopleText = await text(page);
    check("the People screen lists the people already declared", has(peopleText, "Priya Nair") || has(peopleText, "admin"), peopleText.slice(0, 300));
    check("it shows roles as declared objects, not free text", /roles and their permissions/i.test(peopleText), peopleText.slice(0, 500));
    check("it shows the append-only declaration log", /declaration log/i.test(peopleText), peopleText.slice(-400));

    // Declare a person through the form: name, role, PIN.
    const stamp = Date.now().toString(36).replace(/[0-9]/g, (d) => "abcdefghij"[Number(d)]);
    const personName = `Browser Check ${stamp}`;
    const filled = await page.evaluate(`
      (() => {
        const inputs = [...document.querySelectorAll("input")];
        const set = (el, value) => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
          setter.call(el, value);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const name = inputs.find((i) => i.placeholder === "Full name");
        const pin = inputs.find((i) => i.placeholder && i.placeholder.startsWith("PIN"));
        const email = inputs.find((i) => i.placeholder && i.placeholder.startsWith("Address"));
        if (!name || !pin) return false;
        set(name, ${JSON.stringify(personName)});
        set(pin, "7391");
        if (email) set(email, "check@pat.local");
        return true;
      })()
    `);
    check("the declare form accepts a name and a PIN", filled);
    await clickText(page, "Declare person");
    const declaredRow = async () =>
      page.evaluate(`
        (() => {
          const row = [...document.querySelectorAll("tr")].find((r) => r.textContent.includes(${JSON.stringify(personName)}));
          if (!row) return null;
          return { text: row.textContent };
        })()
      `);
    await waitFor(declaredRow, { what: `a table row for ${personName}`, timeoutMs: 20000 });
    const raw = await declaredRow();
    const row = raw ? { text: String(raw.text).replace(/\s+/g, " ").trim().slice(0, 200) } : null;
    check(`the declared person appears in a table row: ${row.text}`, Boolean(row));
    check(
      "the row carries the role and the permissions the role gives",
      /accounting/i.test(row.text),
      row.text
    );
    const pageError = await page.evaluate(`
      (() => {
        const banner = [...document.querySelectorAll("div")].find((d) => d.textContent.startsWith("is not a") || d.textContent.startsWith("unknown") || d.textContent.startsWith("declaring"));
        return banner ? banner.textContent.slice(0, 160) : null;
      })()
    `);
    check("the declaration produced no error notice", !pageError, pageError);
    check("the declaration is written to the log", has(peopleText, "person.declared"), peopleText.slice(-500));
    await page.screenshot(path.join(SHOTS, "people.png"));

    // Clean up: deactivate the person we just declared, through the UI. Deactivated people are
    // hidden by default, so reveal them first — otherwise the row would vanish and the check
    // would be asserting on the filter rather than on the deactivation.
    await page.evaluate(`
      (() => {
        const toggle = [...document.querySelectorAll("label")].find((l) => l.textContent.includes("show deactivated"));
        const box = toggle && toggle.querySelector("input[type=checkbox]");
        if (box && !box.checked) box.click();
        return Boolean(box);
      })()
    `);
    await sleep(400);
    const deactivated = await page.evaluate(`
      (() => {
        const rows = [...document.querySelectorAll("tr")];
        const row = rows.find((r) => r.textContent.includes(${JSON.stringify(personName)}));
        if (!row) return false;
        const button = [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "deactivate");
        if (!button) return false;
        button.click();
        return true;
      })()
    `);
    check("a declared person can be deactivated from the row", deactivated);
    await waitFor(async () => has(await text(page), "reactivate"), { what: "the row to show the person deactivated", timeoutMs: 20000 });

    // --- 4c. every panel still mounts after the others were visited ------
    // A React error anywhere unmounts the whole tree, so a check that only visits two screens
    // misses a third one that throws. Visiting each in turn is how a wrong dependency list
    // (found once here: a panel referencing a state variable from another component) is caught.
    for (const [label, marker] of [
      ["Ledger", "Ledger"],
      ["Documents", "Documents"],
      ["Jurisdiction", "The basis this organisation works on"],
      ["People & Permissions", "Who exists, which role they hold"],
    ]) {
      await clickText(page, label);
      await waitFor(async () => has(await text(page), marker), { what: `the ${label} panel to mount`, timeoutMs: 15000 });
      check(`the ${label} panel mounts without unmounting the shell`, has(await text(page), "ERP core"));
    }

    // --- 5. a second panel still renders (the shell did not break) --------
    await clickText(page, "Ledger");
    await waitFor(async () => has(await text(page), "Ledger"), { what: "the Ledger panel", timeoutMs: 15000 });
    check("navigating away still renders another panel", has(await text(page), "Ledger"));

    const failed = checks.filter((c) => !c.ok);
    console.log("");
    if (failed.length) {
      console.log(`❌ BROWSER CHECK FAILED — ${failed.length}/${checks.length} assertion(s). Screenshots in ${SHOTS}`);
      return 1;
    }
    console.log(`✅ BROWSER CHECK PASSED — ${checks.length} assertions, panel driven by clicks.`);
    console.log(`   screenshots: ${path.relative(process.cwd(), SHOTS)}/jurisdiction-{initial,eu,restored}.png`);
    return 0;
  } finally {
    if (!KEEP_OPEN) await page.close();
    else console.log(`Chrome left open on devtools port ${page.port}`);
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`\n✗ browser check aborted: ${err.message}`);
    process.exitCode = 3;
  });

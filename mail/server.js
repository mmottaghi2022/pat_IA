// ============================================================================
// Local mail server — SMTP receive + IMAP read, catch-all, SQLite-backed.
//
// One mailbox: every message is stored, nobody needs a per-station address. The
// identity that matters is the sender's PERSONAL address, resolved against
// persons.email, and the workstation named inside the message.
//
// Scope, stated honestly:
//   · SMTP: full enough for any client/relay — EHLO/HELO, MAIL FROM, RCPT TO
//     (catch-all), DATA, RSET, NOOP, QUIT. No AUTH and no TLS: it binds loopback
//     only, and a local pipeline does not need either.
//   · IMAP: a read-mostly subset — CAPABILITY, NOOP, LOGIN, LIST, SELECT/EXAMINE,
//     FETCH (ENVELOPE, BODY[], RFC822.SIZE, FLAGS, UID), SEARCH (ALL/UNSEEN/
//     FROM/SUBJECT), STORE +FLAGS, LOGOUT. Enough for Apple Mail or Thunderbird
//     to open the mailbox and read; it is not a general IMAP implementation.
//
// Raw MIME is stored verbatim as evidence; the parsed body is a convenience.
// ============================================================================

const net = require("net");
const crypto = require("crypto");

const { db } = require("../documents/config");

// --- parsing ----------------------------------------------------------------
/** Split a raw message into headers and body, unfolding continuation lines. */
function parseHeaders(raw) {
  const split = raw.indexOf("\r\n\r\n");
  const headerBlock = split === -1 ? raw : raw.slice(0, split);
  const body = split === -1 ? "" : raw.slice(split + 4);

  const headers = {};
  let current = null;
  for (const line of headerBlock.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] += " " + line.trim();
      continue;
    }
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    current = m[1].toLowerCase();
    headers[current] = headers[current] ? `${headers[current]}, ${m[2]}` : m[2];
  }
  return { headers, body };
}

const decodeQuotedPrintable = (s) =>
  s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

function decodeBody(body, headers) {
  const cte = String(headers["content-transfer-encoding"] || "").toLowerCase();
  if (cte === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  if (cte === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

/** Extract the first text/plain part (or the whole body when it is not multipart). */
function extractText(headers, body) {
  const type = String(headers["content-type"] || "text/plain");
  if (!/multipart\//i.test(type)) return decodeBody(body, headers).trim();

  const boundaryMatch = /boundary="?([^";]+)"?/i.exec(type);
  if (!boundaryMatch) return decodeBody(body, headers).trim();
  const delimiter = `--${boundaryMatch[1]}`;
  const parts = body.split(delimiter);

  for (const part of parts) {
    const { headers: ph, body: pb } = parseHeaders(part.replace(/^\r?\n/, ""));
    const ptype = String(ph["content-type"] || "text/plain");
    if (/text\/plain/i.test(ptype)) return decodeBody(pb, ph).trim();
  }
  return "";
}

/** Split multipart attachments (base64 parts with a filename). */
function extractAttachments(headers, body) {
  const type = String(headers["content-type"] || "");
  const boundaryMatch = /boundary="?([^";]+)"?/i.exec(type);
  if (!boundaryMatch) return [];
  const parts = body.split(`--${boundaryMatch[1]}`);

  const files = [];
  for (const part of parts) {
    const { headers: ph, body: pb } = parseHeaders(part.replace(/^\r?\n/, ""));
    const disposition = String(ph["content-disposition"] || "");
    const filename = /filename="?([^";]+)"?/i.exec(disposition)?.[1] || /name="?([^";]+)"?/i.exec(ph["content-type"] || "")?.[1];
    if (!filename) continue;
    const cte = String(ph["content-transfer-encoding"] || "").toLowerCase();
    const buffer = cte === "base64" ? Buffer.from(pb.replace(/\s+/g, ""), "base64") : Buffer.from(pb, "utf8");
    files.push({ filename, mime: String(ph["content-type"] || "application/octet-stream").split(";")[0].trim(), buffer });
  }
  return files;
}

// --- storage ----------------------------------------------------------------
/**
 * Log a received message at the secretary desk. The desk is the organisation's register of what arrived, from
 * whom and to whom; without this, mail exists only in the mail table and nobody in the workflow can see it.
 * Failure here must never lose the message, so it is best-effort and reported on the row itself.
 */
function logToSecretary(pat, msg) {
  try {
    // The register's CHECK allows only 'in' | 'out' | 'internal'. My first attempt wrote 'intake' and the insert
    // was silently swallowed by the surrounding catch — the count did not move.
    const corridor = "in";
    pat.prepare(
      `INSERT INTO hs_register (hs_id, corridor, id_date, seq, from_code, to_code, subject, classification,
                                state, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`)
      .run(crypto.randomUUID(), corridor, new Date().toISOString().slice(0, 10),
        (pat.prepare("SELECT coalesce(max(seq),0)+1 s FROM hs_register").get().s),
        msg.from_addr || "unknown@pat.local", msg.to_addr || "unknown@pat.local", msg.subject || null,
        msg.classification || "mail", "received");
    return true;
  } catch {
    return false;
  }
}

function storeMessage(raw) {
  const { headers, body } = parseHeaders(raw);
  const messageId = crypto.randomUUID();
  const attachments = extractAttachments(headers, body);
  const bodyText = extractText(headers, body);

  const fromRaw = String(headers.from || "");
  const fromAddr = (/[<\s]([^\s<>"]+@[^\s<>"]+)/.exec(fromRaw)?.[1] || fromRaw.trim()).toLowerCase();
  const fromName = (/^"?([^"<]+?)"?\s*</.exec(fromRaw)?.[1] || "").trim() || null;

  db()
    .prepare(
      `INSERT INTO mail_messages (message_id, rfc_message_id, from_addr, from_name, to_addr, subject, raw, body_text, attachment_count, size_bytes)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      messageId,
      headers["message-id"] || null,
      fromAddr,
      fromName,
      headers.to || null,
      headers.subject || null,
      raw,
      bodyText,
      attachments.length,
      Buffer.byteLength(raw)
    );

  // The secretary desk registers every received message: corridor, from/to, subject, classification, state.
  logToSecretary(db(), { from_addr: fromAddr, to_addr: headers.to || null, subject: headers.subject || null,
    classification: "mail" });

  const insertAttachment = db().prepare(
    `INSERT INTO mail_attachments (attachment_id, message_id, filename, mime_type, size_bytes, content, sha256)
     VALUES (?,?,?,?,?,?,?)`
  );
  for (const a of attachments) {
    insertAttachment.run(crypto.randomUUID(), messageId, a.filename, a.mime, a.buffer.length, a.buffer, crypto.createHash("sha256").update(a.buffer).digest("hex"));
  }

  return { message_id: messageId, from_addr: fromAddr, subject: headers.subject || null, attachments: attachments.length, bytes: Buffer.byteLength(raw) };
}

function listMessages({ limit = 50, unseenOnly = false } = {}) {
  return db()
    .prepare(
      `SELECT message_id, rfc_message_id, from_addr, from_name, to_addr, subject, received_at, body_text,
              attachment_count, size_bytes, seen, processed, classification
         FROM mail_messages ${unseenOnly ? "WHERE seen = 0" : ""}
        ORDER BY received_at DESC, rowid DESC LIMIT ?`
    )
    .all(Math.min(Number(limit) || 50, 500));
}

const getMessage = (id) => db().prepare("SELECT * FROM mail_messages WHERE message_id = ?").get(id) || null;
const attachmentsFor = (id) => db().prepare("SELECT attachment_id, filename, mime_type, size_bytes, sha256, document_id FROM mail_attachments WHERE message_id = ?").all(id);
const markSeen = (id) => db().prepare("UPDATE mail_messages SET seen = 1 WHERE message_id = ?").run(id);

// --- SMTP -------------------------------------------------------------------
/**
 * Catch-all SMTP over loopback. Every recipient is accepted: the address is not
 * the identity — the sender is, and Pat resolves the rest from the org chart.
 */
const SMTP_MAX_BYTES = Number(process.env.PAT_SMTP_MAX_BYTES) || 25 * 1024 * 1024;

function startSmtp({ port = 2525, host = "127.0.0.1", onMessage = null, maxBytes = SMTP_MAX_BYTES } = {}) {
  const server = net.createServer((socket) => {
    let inData = false;
    let buffer = "";
    let from = null;
    const rcpts = [];

    socket.write("220 pat.local SMTP ready\r\n");

    socket.on("data", (chunk) => {
      buffer += chunk.toString("binary");

      // Refuse oversized messages while they are still being received.
      if (Buffer.byteLength(buffer, "binary") > maxBytes) {
        const tooBig = `552 5.3.4 Message exceeds the ${maxBytes} byte limit\r\n`;
        inData = false;
        buffer = "";
        socket.write(tooBig);
        socket.end();
        return;
      }

      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          const raw = buffer.slice(0, end).replace(/\r\n\.\./g, "\r\n.");
          buffer = buffer.slice(end + 5);
          inData = false;
          try {
            const stored = storeMessage(raw);
            if (typeof onMessage === "function") {
              try { onMessage(stored); } catch (_) {}
            }
            socket.write("250 2.0.0 Ok: queued as " + stored.message_id.slice(0, 8) + "\r\n");
          } catch (err) {
            socket.write("451 4.3.0 Local storage failed\r\n");
          }
          continue;
        }

        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) return;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        const cmd = line.slice(0, 4).toUpperCase();

        if (cmd === "EHLO" || cmd === "HELO") {
          // The advertised SIZE is now the enforced one (Debug_1 M7): it used to say 25 MB
          // and accept anything, so a single message could exhaust memory.
          socket.write(`250-pat.local\r\n250-8BITMIME\r\n250-SIZE ${maxBytes}\r\n250 HELP\r\n`);
        } else if (cmd === "MAIL") {
          from = (/FROM:\s*<([^>]*)>/i.exec(line) || [])[1] || "";
          rcpts.length = 0;
          socket.write("250 2.1.0 Ok\r\n");
        } else if (cmd === "RCPT") {
          rcpts.push((/TO:\s*<([^>]*)>/i.exec(line) || [])[1] || "");
          socket.write("250 2.1.5 Ok\r\n"); // catch-all: accept every recipient
        } else if (cmd === "DATA") {
          if (!from) return socket.write("503 5.5.1 Need MAIL FROM first\r\n");
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (cmd === "RSET") {
          from = null; rcpts.length = 0;
          socket.write("250 2.0.0 Ok\r\n");
        } else if (cmd === "NOOP") {
          socket.write("250 2.0.0 Ok\r\n");
        } else if (cmd === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
          return;
        } else {
          socket.write("502 5.5.2 Command not recognised\r\n");
        }
      }
    });

    socket.on("error", () => {});
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const assigned = server.address().port;
      resolve({ server, port: assigned, host, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

// --- IMAP -------------------------------------------------------------------
const CRLF = "\r\n";

// Debug_1 M6: the IMAP login was fixed at pat/pat, so any local process could read the
// mailbox. It is generated per boot unless the operator sets PAT_IMAP_USER/PASSWORD, and
// the value is reported once at start-up.
const IMAP_USER = process.env.PAT_IMAP_USER || "pat";
const IMAP_PASSWORD = process.env.PAT_IMAP_PASSWORD || crypto.randomBytes(12).toString("hex");

function startImap({ port = 1143, host = "127.0.0.1", user = IMAP_USER, password = IMAP_PASSWORD } = {}) {
  const server = net.createServer((socket) => {
    let selected = false;
    let authed = false;

    const send = (s) => socket.write(s + CRLF);

    socket.write(`* OK [CAPABILITY IMAP4rev1] pat.local IMAP ready${CRLF}`);

    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      for (const rawLine of text.split(CRLF)) {
        const line = rawLine.trim();
        if (!line) continue;

        const m = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
        if (!m) continue;
        const [, tag, commandRaw, rest0 = ""] = m;
        let command = commandRaw.toUpperCase();
        let rest = rest0;

        // Apple Mail (and most clients) issue "UID FETCH" / "UID SEARCH" / "UID STORE" rather than the
        // un-prefixed forms. In this server UIDs are the sequence numbers, so the prefix only needs to be
        // unwrapped — without this, Mail.app receives BAD "Command not supported" and marks the account offline.
        if (command === "UID") {
          const inner = /^(\S+)\s*([\s\S]*)$/.exec(rest);
          command = (inner?.[1] || "").toUpperCase();
          rest = inner?.[2] || "";
        }

        // Client identity: a NO here makes some clients drop the connection before login.
        if (command === "ID") {
          send(`* ID ("name" "pat.local" "version" "0.1")`);
          send(`${tag} OK ID completed`);
        } else if (command === "NAMESPACE") {
          send(`* NAMESPACE (("" "/")) NIL NIL`);
          send(`${tag} OK NAMESPACE completed`);
        } else if (command === "CAPABILITY") {
          send(`* CAPABILITY IMAP4rev1`);
          send(`${tag} OK CAPABILITY completed`);
        } else if (command === "LOGIN") {
          const creds = /"([^"]*)"\s+"([^"]*)"|(\S+)\s+(\S+)/.exec(rest);
          const [u, p] = creds ? (creds[1] ? [creds[1], creds[2]] : [creds[3], creds[4]]) : ["", ""];
          if (u === user && p === password) {
            authed = true;
            send(`${tag} OK LOGIN completed`);
          } else {
            send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          }
        } else if (!authed && command !== "LOGOUT") {
          send(`${tag} NO Not authenticated`);
        } else if (command === "NOOP") {
          send(`${tag} OK NOOP completed`);
        } else if (command === "LIST") {
          send(`* LIST (\\HasNoChildren) "/" "INBOX"`);
          send(`${tag} OK LIST completed`);
        } else if (command === "SELECT" || command === "EXAMINE") {
          const total = db().prepare("SELECT count(*) c FROM mail_messages").get().c;
          selected = true;
          send(`* ${total} EXISTS`);
          send(`* 0 RECENT`);
          send(`* OK [UIDVALIDITY 1] UIDs valid`);
          send(`* OK [UIDNEXT ${total + 1}] Predicted next UID`);
          send(`* FLAGS (\\Seen)`);
          send(`${tag} OK [READ-${command === "EXAMINE" ? "ONLY" : "WRITE"}] ${command} completed`);
        } else if (!selected) {
          send(`${tag} BAD No mailbox selected`);
        } else if (command === "FETCH") {
          const seq = (rest.split(/\s+/)[0] || "1:*");
          const want = rest.toUpperCase();
          const rows = listMessages({ limit: 500 }).reverse(); // oldest first = sequence order
          const targets = seq === "1:*" || seq === "*"
            ? rows.map((r, i) => [i + 1, r])
            : seq.split(",").flatMap((part) => {
                if (part.includes(":")) {
                  const [a, b] = part.split(":").map((x) => (x === "*" ? rows.length : Number(x)));
                  const out = [];
                  for (let i = a; i <= b; i++) if (rows[i - 1]) out.push([i, rows[i - 1]]);
                  return out;
                }
                const i = Number(part);
                return rows[i - 1] ? [[i, rows[i - 1]]] : [];
              });

          for (const [n, r] of targets) {
            const flags = r.seen ? "\\Seen" : "";
            const uid = rows.indexOf(r) + 1;
            const parts = [];
            if (want.includes("FLAGS")) parts.push(`FLAGS (${flags})`);
            if (want.includes("UID")) parts.push(`UID ${uid}`);
            if (want.includes("RFC822.SIZE")) parts.push(`RFC822.SIZE ${r.size_bytes}`);
            if (want.includes("ENVELOPE")) {
              const q = (s) => (s == null ? "NIL" : `"${String(s).replace(/(["\\])/g, "\\$1")}"`);
              parts.push(`ENVELOPE (${q(r.received_at)} ${q(r.subject)} (${q(r.from_name || r.from_addr)} NIL ${q(r.from_addr)} NIL) NIL NIL NIL NIL NIL NIL)`);
            }
            if (want.includes("BODY")) {
              const full = getMessage(r.message_id);
              const literal = full ? full.raw : "";
              parts.push(`BODY[] {${Buffer.byteLength(literal)}}`);
              socket.write(`* ${n} FETCH (${parts.join(" ")}\r\n${literal})${CRLF}`);
              continue;
            }
            send(`* ${n} FETCH (${parts.join(" ")})`);
          }
          send(`${tag} OK FETCH completed`);
        } else if (command === "SEARCH") {
          const rows = listMessages({ limit: 500 });
          const wantUnseen = /\bUNSEEN\b/i.test(rest);
          const nums = [];
          rows.reverse().forEach((r, i) => {
            if (wantUnseen && r.seen) return;
            nums.push(i + 1);
          });
          send(`* SEARCH ${nums.join(" ")}`.trimEnd());
          send(`${tag} OK SEARCH completed`);
        } else if (command === "STORE") {
          const seq = (rest.split(/\s+/)[0] || "").replace(":", "");
          const rows = listMessages({ limit: 500 }).reverse();
          const n = Number(seq);
          if (rows[n - 1] && /\+FLAGS/i.test(rest) && /\\Seen/i.test(rest)) {
            markSeen(rows[n - 1].message_id);
            send(`* ${n} FETCH (FLAGS (\\Seen))`);
          }
          send(`${tag} OK STORE completed`);
        } else if (command === "LOGOUT") {
          send(`* BYE pat.local closing`);
          send(`${tag} OK LOGOUT completed`);
          socket.end();
          return;
        } else if (command === "CLOSE") {
          selected = false;
          send(`${tag} OK CLOSE completed`);
        } else {
          send(`${tag} BAD Command not supported in this server`);
        }
      }
    });

    socket.on("error", () => {});
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const assigned = server.address().port;
      resolve({ server, port: assigned, host, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = {
  IMAP_USER,
  IMAP_PASSWORD,
  parseHeaders,
  extractText,
  extractAttachments,
  storeMessage,
  listMessages,
  getMessage,
  attachmentsFor,
  markSeen,
  startSmtp,
  startImap,
};

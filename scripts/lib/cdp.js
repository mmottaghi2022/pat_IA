// ============================================================================
// scripts/lib/cdp.js — a minimal Chrome DevTools Protocol client.
//
// Why hand-rolled: the dashboard is transpiled in the browser by Babel standalone, so the only
// way to know it renders is to render it. Installing puppeteer to prove a panel loads is a
// 300 MB dependency in a project that has three; this file is 120 lines and speaks the same
// protocol.
//
// It implements exactly what a check needs: launch a headless Chrome, open a page target, send
// commands, evaluate expressions (awaited, by value), capture a screenshot. It is not a test
// framework and does not pretend to be: no events beyond load, no input synthesis beyond what
// `Runtime.evaluate` can do, and a hard timeout on every call.
// ============================================================================

const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) {
      /* next */
    }
  }
  return null;
}

/** One WebSocket connection to the DevTools endpoint. */
class WebSocketConnection {
  constructor(socket, buffered) {
    this.socket = socket;
    this.buffer = buffered || Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.fragments = [];
    this.fragmentOpcode = null;
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error("devtools connection closed"));
      }
      this.pending.clear();
    });
    socket.on("error", (err) => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.readFrame();
      if (!frame) return;
      if (frame.opcode === 0x8) {
        this.socket.end();
        return;
      }
      if (frame.opcode === 0x9) {
        this.writeFrame(0xa, frame.payload);
        continue;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode === 0x0) {
        this.fragments.push(frame.payload);
        if (frame.fin) {
          const payload = Buffer.concat(this.fragments);
          const opcode = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = null;
          this.deliver(opcode, payload);
        }
        continue;
      }
      if (!frame.fin) {
        this.fragmentOpcode = frame.opcode;
        this.fragments = [frame.payload];
        continue;
      }
      this.deliver(frame.opcode, frame.payload);
    }
  }

  readFrame() {
    const buffer = this.buffer;
    if (buffer.length < 2) return null;
    const fin = (buffer[0] & 0x80) !== 0;
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < offset + 2) return null;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) return null;
      const big = buffer.readBigUInt64BE(offset);
      if (big > BigInt(64 * 1024 * 1024)) throw new Error("devtools frame too large");
      length = Number(big);
      offset += 8;
    }
    let mask = null;
    if (masked) {
      if (buffer.length < offset + 4) return null;
      mask = buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buffer.length < offset + length) return null;
    let payload = buffer.subarray(offset, offset + length);
    if (mask) {
      const copy = Buffer.allocUnsafe(payload.length);
      for (let i = 0; i < payload.length; i += 1) copy[i] = payload[i] ^ mask[i % 4];
      payload = copy;
    }
    this.buffer = buffer.subarray(offset + length);
    return { fin, opcode, payload };
  }

  writeFrame(opcode, payload) {
    const mask = crypto.randomBytes(4);
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) masked[i] = payload[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  deliver(opcode, payload) {
    if (opcode !== 0x1) return;
    let message;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch (_) {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject, timer } = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) reject(new Error(`${message.error.message}${message.error.data ? `: ${message.error.data}` : ""}`));
      else resolve(message.result);
      return;
    }
    if (this.onEvent) this.onEvent(message);
  }

  send(method, params = {}, { timeoutMs = 30000 } = {}) {
    if (this.closed) return Promise.reject(new Error("devtools connection closed"));
    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), "utf8");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`devtools call ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.writeFrame(0x1, payload);
    });
  }

  close() {
    try {
      this.writeFrame(0x8, Buffer.alloc(0));
    } catch (_) {
      /* already gone */
    }
    this.socket.end();
  }
}

function httpJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: pathname, timeout: 5000 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error(`${pathname} returned non-JSON: ${body.slice(0, 200)}`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${pathname} timed out`)));
    req.on("error", reject);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 120, what = "condition" } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}${lastError ? ` (last error: ${lastError.message})` : ""}`);
}

/**
 * Launch headless Chrome and connect to its page target.
 *
 * `--remote-debugging-port=0` lets the OS choose the port; Chrome announces it on stderr, which
 * is the only reliable way to read it without racing a fixed port another test may hold.
 */
async function launch({ width = 1440, height = 1200, chrome = findChrome() } = {}) {
  if (!chrome) throw new Error("no Chrome/Chromium found; set CHROME_BIN");
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-cdp-"));
  const child = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--hide-scrollbars",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  let stderr = "";
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not announce a devtools port.\n${stderr}`)), 20000);
    const onData = (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited with ${code} before announcing a port.\n${stderr}`));
    });
  });

  const targets = await waitFor(
    async () => {
      const list = await httpJson(port, "/json/list");
      return list.find((t) => t.type === "page") || null;
    },
    { what: "a page target" }
  );

  const wsUrl = new URL(targets.webSocketDebuggerUrl);
  const key = crypto.randomBytes(16).toString("base64");
  const socket = net.connect(Number(wsUrl.port), wsUrl.hostname);
  const { buffered, header } = await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(
        `GET ${wsUrl.pathname} HTTP/1.1\r\nHost: ${wsUrl.hostname}:${wsUrl.port}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let preamble = Buffer.alloc(0);
    const onData = (chunk) => {
      preamble = Buffer.concat([preamble, chunk]);
      const end = preamble.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.removeListener("data", onData);
      const head = preamble.subarray(0, end).toString();
      if (!/^HTTP\/1\.1 101/i.test(head)) return reject(new Error(`websocket upgrade refused:\n${head}`));
      resolve({ header: head, buffered: preamble.subarray(end + 4) });
    };
    socket.on("data", onData);
  });
  void header;

  const connection = new WebSocketConnection(socket, buffered);
  const page = {
    port,
    connection,
    chrome: child,
    userDataDir,
    async call(method, params, options) {
      return connection.send(method, params, options);
    },
    async evaluate(expression, { timeoutMs = 30000 } = {}) {
      const result = await connection.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
        { timeoutMs }
      );
      if (result.exceptionDetails) {
        const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
        throw new Error(`page threw: ${detail}`);
      }
      return result.result?.value;
    },
    async goto(url) {
      await connection.send("Page.navigate", { url });
      await waitFor(
        async () => (await page.evaluate("document.readyState")) === "complete",
        { what: `document.readyState complete at ${url}`, timeoutMs: 30000 }
      );
    },
    async screenshot(file) {
      const { data } = await connection.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      return file;
    },
    async close() {
      connection.close();
      child.kill("SIGTERM");
      await sleep(200);
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch (_) {
        /* best effort */
      }
    },
  };

  await connection.send("Page.enable");
  await connection.send("Runtime.enable");
  return page;
}

module.exports = { launch, findChrome, waitFor, sleep };

// ============================================================================
// Mail — the local, catch-all mail server and the intake that gives it meaning.
// ============================================================================

const server = require("./server");
const intake = require("./intake");

/**
 * Start the SMTP and IMAP listeners.
 *
 * Both bind loopback only. Nothing here reaches the internet: this is the
 * enterprise's own mail, and Pat is the only reader.
 */
async function start({
  smtpPort = 2525,
  imapPort = 1143,
  host = "127.0.0.1",
  // Debug_1 M6: these defaulted to pat/pat, so any local process could read the mailbox.
  // Generated per boot unless the operator sets them; the login is printed once.
  user = server.IMAP_USER,
  password = server.IMAP_PASSWORD,
  onMessage = null,
} = {}) {
  const smtp = await server.startSmtp({ port: smtpPort, host, onMessage });
  const imap = await server.startImap({ port: imapPort, host, user, password });
  return {
    smtp: { host: smtp.host, port: smtp.port },
    imap: { host: imap.host, port: imap.port, user, password },
    close: async () => {
      await smtp.close();
      await imap.close();
    },
  };
}

module.exports = { ...server, intake, start };

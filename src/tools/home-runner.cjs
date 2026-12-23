"use strict";

// A private, expiring channel to one T3 window. No listening port, daemon,
// polling of project trees, terminal input containing prompts, or GitLab
// credentials in the renderer. Only signed, sequential messages are accepted.
const fs = require("node:fs");
const path = require("node:path");
const { createHmac, createHash, randomBytes, createCipheriv } = require("node:crypto");
const { atomic } = require("./home-store.cjs");
const { safeError } = require("./home.cjs");
const { openDesk } = require("./home-desk.cjs");
const { key } = require("./session.cjs");

function listen(home, init, ttl = 150000) {
  const { id, secret, owner } = init;
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9-]{72}$/.test(secret) || Math.abs(Date.now() - init.time) > 60000)
    throw Error("Invalid request.");
  const desk = openDesk(home, owner, { cli: init.cli });
  const input = path.join(owner.root, ".my-t3-agents", owner.environment, owner.agent);
  const output = path.join(desk.store.dir, "reply-" + id + ".json");
  const failure = path.join(desk.store.dir, "reply-" + id + "-error.json");
  const name = "control-" + id + ".json";
  const request = path.join(input, name);
  const sign = data => createHmac("sha256", secret).update(data).digest("hex");
  // The reply may outlive a killed terminal. Leave no plaintext copy of a
  // private report, skill or MR in the disposable transport or UI cache.
  const keyBytes = createHash("sha256").update("reply:" + secret).digest();
  const send = (value, destination = output) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keyBytes, iv);
    const data = Buffer.concat([iv, cipher.update(JSON.stringify(value), "utf8"), cipher.final(), cipher.getAuthTag()])
      .toString("base64");
    atomic(destination, { data, mac: sign(data) });
  };
  let last = 0, busy = false, pending, timeout;
  const watcher = fs.watch(input, (_event, file) => {
    if (!file || file === name) {
      clearTimeout(pending);
      pending = setTimeout(receive, 20);
    }
  });
  const renew = () => {
    clearTimeout(timeout);
    timeout = setTimeout(close, ttl);
  };
  function close() {
    watcher.close();
    clearTimeout(pending);
    clearTimeout(timeout);
    desk.close();
    for (const file of [request, output, failure]) {
      try {
        if (fs.lstatSync(file).isFile() && key(fs.realpathSync(file)) === key(file)) fs.unlinkSync(file);
      } catch { /* A closed tab or a removed project may already be gone. */ }
    }
  }
  async function receive() {
    if (busy) return;
    let message;
    try {
      if (key(fs.realpathSync(request)) !== key(request) || fs.statSync(request).size > 32768) return;
      const { data, mac } = JSON.parse(fs.readFileSync(request, "utf8"));
      if (sign(data) !== mac) return;
      message = JSON.parse(data);
      if (message.seq !== last + 1 || Math.abs(Date.now() - message.time) > 60000) return;
    } catch { return; }
    busy = true;
    last++;
    clearTimeout(timeout);
    if (message.action === "close") return close();
    let pulse;
    const progress = () => send({ seq: last, pending: true, at: Date.now() });
    try {
      progress();
      pulse = setInterval(() => {
        try { progress(); } catch { /* The final response has its own failure path. */ }
      }, 5000);
      let result;
      try {
        const command = message.action === "page" ? desk.store.page(message.section, message.offset, undefined, message.id)
            : await desk.request(message, true);
        result = { seq: last, command };
      } catch (e) { result = { seq: last, error: safeError(e) }; }
      send(result);
    } catch {
      // A final reply can be blocked after SQLite has committed. Use a
      // separate signed file and let the desktop reconcile the reserved IDs.
      try {
        send({ seq: last, error: "Home reply file is locked. Refresh to reconcile the original request." }, failure);
      } catch { /* The desktop will detect the missing heartbeat. */ }
    } finally {
      clearInterval(pulse);
      busy = false;
      renew();
    }
  }
  renew();
  try { send({ seq: 0 }); } catch (error) { close(); throw error; }
  return close;
}

if (require.main === module) {
  try {
    const init = JSON.parse(process.env.MY_T3_HOME_CHANNEL);
    delete process.env.MY_T3_HOME_CHANNEL;
    if (process.argv[2] !== init.id) throw Error();
    listen(path.resolve(__dirname, "../../.."), init);
  } catch {
    process.stderr.write("Home Agent unavailable. Reopen the original local workspace.\n");
    process.exitCode = 1;
  }
}
module.exports = { listen };

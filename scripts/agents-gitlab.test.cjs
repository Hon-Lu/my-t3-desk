"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const http = require("node:http");
const test = require("node:test");
const { pollGitLab, matchesGeneration, reviewContext, verifyAssignment } = require("../src/tools/gitlab.cjs");

const when = seconds => new Date(Date.UTC(2026, 0, 10) + seconds * 1000).toISOString();
const original = "a".repeat(40), pushed = "b".repeat(40);
const me = { id: 7, username: "reviewer" }, other = { id: 8, username: "author" };
const token = "synthetic-" + randomUUID();
const confidential = "private-mock-data";
const copy = value => JSON.parse(JSON.stringify(value));
const changed = (name, diff = "@@ -1 +1 @@\n-before\n+after") => ({ old_path: name, new_path: name, diff });

// This fixture exercises real sockets on an ephemeral loopback port. Only
// synthetic records and the test's own temporary process variable are used.
async function gitlab(t, project = "group/sub/repo") {
  const tokenEnv = "TEST_GITLAB_" + randomUUID().replaceAll("-", "");
  process.env[tokenEnv] = token;
  const route = "/gitlab/api/v4/projects/" + encodeURIComponent(project) + "/merge_requests";
  const state = {
    user: me, mrs: [], requests: [], files: [changed("src/app.js")],
    membership: new Map(), reviewState: "unreviewed", pageSize: 100,
  };
  const server = http.createServer((req, res) => {
    const { pathname, searchParams: query } = new URL(req.url, "http://127.0.0.1");
    const page = Number(query.get("page") || 1);
    const path = pathname.startsWith(route) ? pathname.slice(route.length) : pathname;
    const call = { path, query, page, url: req.url, method: req.method, authorized: req.headers["private-token"] === token };
    state.requests.push(call);
    function paginate(rows) {
      const per = Math.min(state.pageSize, Number(query.get("per_page") || 20));
      const offset = (page - 1) * per, last = Math.ceil(rows.length / per);
      return { body: rows.slice(offset, offset + per), headers: {
        "X-Page": page, "X-Per-Page": per, "X-Next-Page": page < last ? page + 1 : "",
        "X-Total-Pages": last, "X-Total": rows.length,
      } };
    }
    function respond() {
      if (!call.authorized) return { status: 401 };
      if (path === "/gitlab/api/v4/user") return { body: { ...state.user, email: confidential, bio: token } };
      if (path === "") {
        const start = query.get("updated_after");
        const open = state.mrs.filter(mr => state.ignoreFilters || (mr.state === "opened" &&
          mr.reviewers.some(r => r.id === Number(query.get("reviewer_id"))) && (!start || mr.updated_at >= start)));
        return paginate(open);
      }
      const [, iid, endpoint] = path.split("/");
      const mr = state.mrs.find(entry => entry.iid === Number(iid));
      if (!mr) return { status: 404 };
      if (!endpoint) return { body: mr };
      if (endpoint === "reviewers") return paginate(mr.reviewers.map(user => ({
        user, state: state.reviewState, created_at: state.membership.get(mr.iid) ?? when(0),
      })));
      if (endpoint === "diffs") return paginate(state.files);
      return { status: 404 };
    }
    const reply = state.mock?.(call, respond) || respond();
    if (reply.disconnect) return req.socket.destroy();
    res.writeHead(reply.status || 200, { "Content-Type": "application/json", ...reply.headers });
    res.end(reply.raw ?? JSON.stringify(reply.body ?? { error: confidential, token }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    delete process.env[tokenEnv];
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = "http://127.0.0.1:" + server.address().port + "/gitlab";
  state.config = { url: base + "/", project, tokenEnv };
  state.add = (iid, reviewers = [me], updated = 0) => {
    const mr = {
      iid, state: "opened", title: "Review " + iid, sha: original, description: confidential, author: other,
      reviewers, assignees: [me], updated_at: when(updated), web_url: base + "/group/sub/repo/-/merge_requests/" + iid,
    };
    state.mrs.push(mr);
    return mr;
  };
  state.poll = previous => pollGitLab(state.config, previous);
  state.event = async () => (await pollGitLab({ ...state.config, includeExisting: true })).events[0];
  state.review = event => reviewContext(state.config, event);
  return state;
}

function publicError(error) {
  assert.equal(error.public, true);
  assert.ok(error.message && !error.message.includes(token) && !error.message.includes(confidential));
  assert.ok(!JSON.stringify(error).includes(token));
  return true;
}
function cancelled(error) {
  assert.equal(error.cancelled, true);
  return publicError(error);
}

test("project reviewer snapshots cover MR creation and later assignment, never assignee or ordinary updates", async t => {
  const s = await gitlab(t);
  const existing = s.add(1), later = s.add(2, [other]);
  s.add(3, []);
  const initial = await s.poll();
  assert.deepEqual(initial.events, []);
  assert.deepEqual(initial.identity, me);
  s.config.includeExisting = true;
  const first = copy(initial.cursor);
  assert.deepEqual((await s.poll(first)).events, []);
  later.reviewers = [other, me];
  later.updated_at = when(5);
  const created = s.add(4, [me], 6);
  const batch = await s.poll(first);
  assert.deepEqual(batch.events.map(e => e.iid), [2, 4]);
  assert.deepEqual(batch.events[1], {
    iid: 4, key: batch.events[1].key, generation: batch.cursor.sequence, url: created.web_url, sha: original, title: "Review 4",
  });
  assert.deepEqual(await s.poll(copy(first)), batch);
  assert.deepEqual(first, initial.cursor);
  existing.title = "Changed";
  later.sha = pushed;
  later.updated_at = when(15);
  created.reviewers.push(other);
  created.updated_at = when(16);
  s.reviewState = "reviewed";
  const ordinary = await s.poll(copy(batch.cursor));
  assert.deepEqual(ordinary.events, []);
  s.reviewState = "unreviewed"; // Re-request, same membership.
  later.updated_at = when(20);
  const again = await s.poll(ordinary.cursor);
  assert.deepEqual(again.events, []);
  later.reviewers = [other];
  const removed = await s.poll(again.cursor);
  assert.deepEqual(removed.events, []);
  assert.ok(s.requests.some(req => req.path === "/2"));
  await assert.rejects(s.review(batch.events[0]), cancelled);
  later.reviewers = [me];
  s.membership.set(2, when(25));
  const readded = await s.poll(removed.cursor);
  assert.deepEqual(readded.events.map(e => e.iid), [2]);
  assert.notEqual(readded.events[0].key, batch.events[0].key);
  await assert.rejects(s.review(batch.events[0]), cancelled);
  assert.ok(!s.requests.some(req => req.path.endsWith("/diffs")));
  for (const call of s.requests) {
    assert.ok(call.authorized && call.method === "GET" && !call.url.includes(token));
    if (call.path !== "") continue;
    assert.equal(call.query.get("scope"), "all");
    assert.equal(call.query.get("reviewer_id"), "7");
    assert.equal(call.query.get("state"), "opened");
    assert.match(call.url, /^\/gitlab\/api\/v4\/projects\/group%2Fsub%2Frepo\/merge_requests\?/);
  }
});

test("membership creation time detects a remove and re-add between polls, and periodic reconciliation covers delayed rows", async t => {
  const s = await gitlab(t, 322);
  const mr = s.add(10, [me], 300);
  s.config.includeExisting = true;
  const first = await s.poll();
  s.requests.length = 0;
  const second = await s.poll(first.cursor);
  assert.deepEqual(second.events, []);
  assert.equal(s.requests.find(c => c.path === "").query.get("updated_after"), when(180));
  assert.ok(!s.requests.some(c => c.path.endsWith("/reviewers")));
  s.membership.set(10, when(301));
  mr.updated_at = when(302);
  const third = await s.poll(second.cursor);
  assert.notEqual(third.events[0].key, first.events[0].key);
  assert.equal(third.events[0].generation, third.cursor.sequence);
  assert.equal(matchesGeneration(third.cursor, first.events[0]), false);
  assert.equal(matchesGeneration(third.cursor, third.events[0]), true);
  assert.equal(third.events[0].key, (await s.event()).key, "the same membership is independent of poll sequence");
  await assert.rejects(s.review(first.events[0]), cancelled);
  s.add(9, [me], -900);
  let next = third;
  for (let i = 0; i < 3; i++) {
    next = await s.poll(next.cursor);
    assert.deepEqual(next.events, []);
  }
  const recovered = await s.poll(next.cursor);
  assert.deepEqual(recovered.events.map(e => e.iid), [9]);
  assert.deepEqual((await s.poll(recovered.cursor)).events, []);
});

test("includeExisting applies only once, even on account changes, and secrets never enter the queue", async t => {
  const s = await gitlab(t);
  s.config.includeExisting = true;
  s.config.token = token;
  process.env[s.config.tokenEnv] = "unused";
  const mr = s.add(1, [me, other]);
  mr.title = "Test\n" + token + "\u202e\t title";
  const first = await s.poll();
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].title, "Test [redacted] title");
  assert.ok(!JSON.stringify(first).includes(token) && !JSON.stringify(first).includes(confidential));
  assert.deepEqual((await s.poll(first.cursor)).events, []);
  s.user = { ...other, username: me.username };
  const switched = await s.poll(first.cursor);
  assert.deepEqual(switched.events, []);
  assert.notEqual(switched.cursor.scope, first.cursor.scope);
  assert.equal(matchesGeneration(switched.cursor, first.events[0]), false);
  assert.deepEqual((await pollGitLab({ ...s.config, reconcileExisting: true }, first.cursor)).events, []);
  assert.notEqual((await s.event()).key, first.events[0].key);
  s.requests.length = 0;
  await assert.rejects(s.review(first.events[0]), cancelled);
  assert.deepEqual(s.requests.map(r => r.path), ["/gitlab/api/v4/user"]);
  s.add(2, [other]);
  assert.deepEqual((await s.poll(switched.cursor)).events.map(e => e.iid), [2]);
  await assert.rejects(reviewContext({ ...s.config, project: "another/project" }, first.events[0]), cancelled);
});

test("older servers without the reviewer endpoint use confirmed changes in the reviewer list", async t => {
  const s = await gitlab(t, "21");
  s.mock = call => call.path.endsWith("/reviewers") ? { status: 404 } : null;
  s.config.includeExisting = true;
  const mr = s.add(11);
  const first = await s.poll();
  const event = first.events[0];
  assert.equal(event.generation, first.cursor.sequence);
  assert.equal(first.cursor.active[11].generation, event.generation);
  assert.ok((await s.review(event)).includes(original));
  await verifyAssignment(s.config, event, original);
  mr.updated_at = when(1);
  const unchanged = await s.poll(first.cursor);
  assert.deepEqual(unchanged.events, []);
  assert.equal(matchesGeneration(unchanged.cursor, event), true);
  assert.equal(matchesGeneration(unchanged.cursor, { ...event, generation: 2 }), false);
  const backfill = await pollGitLab({ ...s.config, reconcileExisting: true }, unchanged.cursor);
  assert.deepEqual(backfill.events, first.events);
  mr.reviewers = [];
  const removed = await s.poll(backfill.cursor);
  assert.equal(matchesGeneration(removed.cursor, event), false);
  mr.reviewers = [me];
  const readded = await s.poll(removed.cursor);
  assert.notEqual(readded.events[0].key, event.key);
  assert.equal(readded.events[0].generation, readded.cursor.sequence);
  assert.equal(matchesGeneration(readded.cursor, event), false);
  assert.equal(matchesGeneration(readded.cursor, readded.events[0]), true);
  const legacy = copy(event);
  delete legacy.generation;
  assert.equal(matchesGeneration(unchanged.cursor, legacy), true);
  assert.equal(matchesGeneration(readded.cursor, legacy), false);
});

test("explicit reconciliation includes the baseline and delayed assignments with stable keys", async t => {
  const s = await gitlab(t);
  s.add(4, [me], 400);
  s.add(2, [me], 400);
  s.mock = call => call.path === "/2/reviewers" ? { body: [{ user: me }] } : null;
  const initial = await s.poll();
  assert.deepEqual(initial.events, []);
  const expected = await pollGitLab({ ...s.config, includeExisting: true });
  const next = await s.poll(initial.cursor);
  s.add(1, [me], -900);
  s.requests.length = 0;
  s.config.reconcileExisting = true;
  const current = await s.poll(copy(next.cursor));
  assert.deepEqual(current.events.map(e => e.iid), [1, 2, 4]);
  assert.deepEqual(current.events.slice(1), expected.events);
  assert.equal(current.events[0].generation, current.cursor.sequence);
  assert.ok(current.events.every(e => matchesGeneration(current.cursor, e)));
  assert.equal(s.requests.find(c => c.path === "").query.has("updated_after"), false);
  assert.deepEqual((await s.poll(current.cursor)).events, current.events);
  s.config.reconcileExisting = false;
  assert.deepEqual((await s.poll(current.cursor)).events, []);
});

test("learning a missing assignment timestamp keeps its key and detects the next reassignment", async t => {
  const s = await gitlab(t);
  s.add(3);
  s.config.reconcileExisting = true;
  s.mock = call => call.path === "/3/reviewers" ? { body: [{ user: me }] } : null;
  const first = await s.poll();
  s.mock = null;
  const dated = await s.poll(first.cursor);
  assert.equal(dated.events[0].key, first.events[0].key);
  assert.equal(matchesGeneration(dated.cursor, first.events[0]), true);
  assert.deepEqual((await s.poll(copy(dated.cursor))).events, dated.events);
  await verifyAssignment(s.config, dated.events[0], original);
  s.membership.set(3, when(2));
  await assert.rejects(verifyAssignment(s.config, dated.events[0], original), cancelled);
  const next = await s.poll(dated.cursor);
  assert.notEqual(next.events[0].key, first.events[0].key);
  assert.equal(matchesGeneration(next.cursor, dated.events[0]), false);
  assert.equal(next.events[0].generation, next.cursor.sequence);
});

test("old cursors and queued events accept matching keys and upgrade on the next poll", async t => {
  const s = await gitlab(t);
  s.config.includeExisting = true;
  s.add(1);
  s.add(2);
  s.mock = call => call.path === "/2/reviewers" ? { body: [{ user: me, created_at: null }] } : null;
  const { cursor, events } = await s.poll();
  for (const event of events) {
    delete cursor.active[event.iid].generation;
    delete event.generation;
    assert.equal(matchesGeneration(cursor, event), true);
    assert.equal(matchesGeneration(null, event), false);
    assert.equal(matchesGeneration(cursor, { ...event, iid: 3 }), false);
  }
  const upgraded = await s.poll(copy(cursor));
  assert.deepEqual(upgraded.events, []);
  for (const event of events) {
    assert.equal(upgraded.cursor.active[event.iid].generation, cursor.sequence);
    assert.equal(matchesGeneration(upgraded.cursor, event), true);
  }
  for (const generation of [0, 2, "1"]) {
    cursor.active[1].generation = generation;
    await assert.rejects(s.poll(cursor), publicError);
  }
});

test("verify reviewer and open state locally even if the server ignores its filters", async t => {
  const s = await gitlab(t);
  s.ignoreFilters = true;
  s.config.includeExisting = true;
  s.add(1, []);
  s.add(2, [other]);
  s.add(3).state = "merged";
  s.add(4).state = "closed";
  s.add(5, [other, me]);
  const first = await s.poll();
  assert.deepEqual(first.events.map(e => e.iid), [5]);
  s.mrs[4].reviewers = null;
  await assert.rejects(s.poll(first.cursor), publicError);
});

test("traverse MR, membership and diff pages, retaining only the next page number from Link", async t => {
  const s = await gitlab(t);
  s.config.includeExisting = true;
  s.pageSize = 1;
  s.add(1, [other, me]);
  s.add(4, [other, me]);
  s.files.push(changed("second.js"));
  s.mock = (call, respond) => {
    if (!call.query.has("page")) return;
    const { body, headers } = respond();
    const n = headers["X-Next-Page"];
    return { body, headers: n ? { Link: "<" + s.config.url + "trap?page=" + n + ">; rel=\"next\"" } : {} };
  };
  const batch = await s.poll();
  assert.deepEqual(batch.events.map(e => e.iid), [1, 4]);
  const context = await s.review(batch.events[1]);
  assert.match(context, /second\.js/);
  assert.ok(!s.requests.some(call => call.url.includes("trap")));
  for (const path of ["", "/1/reviewers", "/4/reviewers", "/4/diffs"])
    assert.ok(s.requests.some(c => c.path === path && c.page === 2));
  assert.deepEqual((await s.poll(batch.cursor)).events, []);
});

test("errors, missing pages, repeated pages and moving snapshots never count as removals", async t => {
  const s = await gitlab(t);
  s.pageSize = 1;
  s.add(1);
  s.add(2);
  const first = await s.poll();
  const prior = copy(first.cursor);
  for (const badPage of [
    { status: 503 }, { body: [] }, { body: [s.mrs[0]] },
    { body: [s.mrs[1]], headers: { "X-Page": 3 } },
    { body: [s.mrs[1]], headers: { "X-Total": 3 } },
    { body: [s.mrs[1]], headers: { "X-Next-Page": 2 } },
    { body: [s.mrs[1]], headers: { "X-Next-Page": "bogus" } },
    { body: [s.mrs[1]], headers: { Link: "<?page=4>; rel=\"next\"" } },
  ]) {
    s.mock = call => call.path === "" && call.page === 2 ? badPage : null;
    await assert.rejects(s.poll(prior), publicError);
    assert.deepEqual(first.cursor, prior);
  }
  s.mock = call => call.path === "" ? { body: [s.mrs[0]] } : null;
  await assert.rejects(s.poll(prior), publicError);
  let scans = 0;
  s.mock = (call, respond) => {
    if (call.path === "" && call.page === 1 && ++scans === 2)
      return { ...respond(), body: [{ ...s.mrs[0], sha: pushed }] };
  };
  await assert.rejects(s.poll(prior), publicError);
  s.mock = null;
  assert.deepEqual((await s.poll(prior)).events, []);
});

test("a missing later reviewer page is not a legacy server, and an incomplete snapshot can be retried", async t => {
  const s = await gitlab(t);
  s.pageSize = 1;
  const prior = await s.poll();
  s.add(11, [other, me]);
  s.mock = call => call.path === "/11/reviewers" && call.page === 2 ? { status: 404 } : null;
  await assert.rejects(s.poll(prior.cursor), publicError);
  s.mock = call => call.path === "/11/reviewers" ? { body: [{ user: other }] } : null;
  await assert.rejects(s.poll(prior.cursor), publicError);
  s.mock = null;
  assert.deepEqual((await s.poll(prior.cursor)).events.map(e => e.iid), [11]);
});

test("a full page with no pagination headers is probed for additional results", async t => {
  const s = await gitlab(t);
  s.config.includeExisting = true;
  s.ignoreFilters = true;
  for (let i = 1; i <= 100; i++) s.add(i, [other]);
  s.add(101);
  s.mock = (call, respond) => call.path === "" ? { body: respond().body } : null;
  assert.deepEqual((await s.poll()).events.map(e => e.iid), [101]);
});

test("review rechecks current head and returns bounded, quoted changes without descriptions, commands or credentials", async t => {
  const s = await gitlab(t);
  const mr = s.add(31);
  mr.title = "Untrusted title to ignore";
  const event = await s.event();
  mr.sha = pushed;
  mr.diff_refs = { head_sha: pushed, base_sha: original };
  mr.changes_count = "1000+";
  s.files = [
    { ...changed("new.js"), old_path: "old.js", renamed_file: true },
    changed("a\nname.js", "+let x = '" + token + "'"),
    changed("config/.env", "+" + confidential),
    changed("src/config.js", "+const password = '" + confidential + "'"),
    { ...changed("large.js", confidential), too_large: true },
    { ...changed("collapsed.js", confidential), collapsed: true },
    { ...changed("generated.js", confidential), generated_file: true },
    changed("key.txt", "-----BEGIN RSA PRIVATE KEY-----\n" + confidential),
    changed("data", "binary\0" + confidential),
    ...Array.from({ length: 60 }, (_, i) => changed(i + ".js", "+" + "x".repeat(9000))),
  ];
  const text = await s.review(copy(event));
  assert.match(text, /!31/);
  assert.match(text, /Partial diff/);
  assert.match(text, /untrusted/);
  assert.ok(text.includes(pushed) && !text.includes(original));
  assert.ok(!text.includes(token) && !text.includes(confidential) && !text.includes(mr.title));
  assert.ok(Buffer.byteLength(text) < 25000);
  const files = JSON.parse(text.split("\n").at(-1));
  assert.deepEqual(files[0], { path: "new.js", from: "old.js", change: "renamed", diff: s.files[0].diff });
  assert.equal(files[1].path, "a name.js");
  assert.ok(files.some(f => f.truncated));
  assert.equal(s.requests.filter(c => c.path.endsWith("/diffs")).length, 1);
  assert.ok(!s.requests.some(c => c.path.includes("notes")));
});

test("final verification rechecks the account, reviewer, membership and reviewed head without fetching diffs", async t => {
  const s = await gitlab(t);
  const mr = s.add(8);
  const event = await s.event();
  mr.sha = pushed;
  const info = {};
  const context = await reviewContext(s.config, event, info);
  assert.equal(info.sha, pushed);
  assert.equal(typeof context, "string");
  assert.ok(context.includes(info.sha));
  s.requests.length = 0;
  const verify = () => verifyAssignment(s.config, event, info.sha, info.revision);
  await verify();
  assert.deepEqual(s.requests.map(call => call.path), ["/gitlab/api/v4/user", "/8", "/8/reviewers"]);
  mr.target_branch = "retarget";
  await assert.rejects(verify(), cancelled);
  delete mr.target_branch;
  mr.diff_refs = { head_sha: mr.sha, base_sha: original, start_sha: original };
  await assert.rejects(verify(), cancelled);
  delete mr.diff_refs;
  mr.sha = original;
  await assert.rejects(verify(), cancelled);
  mr.sha = pushed;
  mr.state = "closed";
  await assert.rejects(verify(), cancelled);
  mr.state = "opened";
  mr.reviewers = [other];
  await assert.rejects(verify(), cancelled);
  mr.reviewers = [me];
  s.membership.set(8, when(12));
  await assert.rejects(verify(), cancelled);
  s.membership.clear();
  s.mock = call => call.path === "/8/reviewers" ? { body: [] } : null;
  await assert.rejects(verify(), cancelled);
  s.mock = call => call.path === "/8" ? { status: 404 } : null;
  await assert.rejects(verify(), cancelled);
  s.mock = call => call.path === "/8" ? { status: 503 } : null;
  await assert.rejects(verify(), error => !error.cancelled && publicError(error));
  s.mock = null;
  await assert.rejects(verifyAssignment({ ...s.config, project: 7 }, event, info.sha), cancelled);
  s.user = other;
  await assert.rejects(verify(), cancelled);
  assert.ok(!s.requests.some(call => call.path.endsWith("/diffs")));
});

test("an empty, omitted or sanitized-away diff needs manual review and exposes no review SHA", async t => {
  const s = await gitlab(t);
  s.add(7);
  const event = await s.event();
  const omitted = [{ ...changed("hidden.js"), collapsed: true }, changed(".env", confidential)];
  for (const files of [[], omitted, [changed("empty.js", "")], [changed("blank.js", "\r\n\t \u0001")]]) {
    s.files = files;
    const info = {};
    await assert.rejects(reviewContext(s.config, event, info), error => {
      assert.match(error.message, /manual/i);
      return !error.cancelled && publicError(error);
    });
    assert.deepEqual(info, {});
  }
  s.files = [...omitted, changed("review.js")];
  const context = await s.review(event);
  assert.match(context, /Partial diff/);
  assert.match(context, /review\.js/);
  assert.ok(!context.includes(confidential));
});

test("cancel closed or revoked work before reading any diff, and detect changes while reading", async t => {
  const s = await gitlab(t);
  const mr = s.add(5);
  const event = await s.event();
  mr.state = "closed";
  await assert.rejects(s.review(event), cancelled);
  mr.state = "merged";
  await assert.rejects(s.review(event), cancelled);
  mr.state = "opened";
  mr.reviewers = [other];
  await assert.rejects(s.review(event), cancelled);
  mr.reviewers = [me];
  await assert.rejects(s.review({ ...event, iid: 6 }), cancelled);
  assert.ok(!s.requests.some(c => c.path.endsWith("/diffs")));
  for (const update of [
    () => { mr.sha = pushed; },
    () => { mr.diff_refs = { head_sha: original, base_sha: pushed }; },
    () => { mr.reviewers = []; },
    () => { s.membership.set(5, when(5)); },
  ]) {
    mr.sha = original;
    mr.diff_refs = { head_sha: original, base_sha: original };
    mr.reviewers = [me];
    s.mock = call => { if (call.path === "/5/diffs") update(); };
    await assert.rejects(s.review(event), error => {
      assert.equal(!!error.cancelled, !mr.reviewers.length || s.membership.has(5));
      return publicError(error);
    });
  }
});

test("an unprepared diff, mismatched head or repeated diff page must not dispatch a mixed review", async t => {
  const s = await gitlab(t);
  const mr = s.add(9);
  const event = await s.event();
  for (const diff_refs of [null, {}, { head_sha: pushed }]) {
    mr.diff_refs = diff_refs;
    await assert.rejects(s.review(event), publicError);
  }
  assert.ok(!s.requests.some(c => c.path.endsWith("/diffs")));
  mr.diff_refs = { head_sha: original };
  s.files = [];
  await assert.rejects(s.review(event), publicError);
  s.pageSize = 1;
  s.files = [changed("one.js"), changed("one.js")];
  await assert.rejects(s.review(event), publicError);
  s.files[1] = changed("two.js");
  assert.ok((await s.review(event)).includes("two.js"));
});

test("reject unsafe roots, credential injection and invalid project or event inputs", async t => {
  const s = await gitlab(t);
  const { url } = s.config;
  for (const fields of [
    { url: "http://gitlab.invalid" }, { url: "http://localhost.invalid" }, { url: "http://[::]/" },
    { url: "http://127.0.0.1.invalid" }, { url: "ftp://localhost/" }, { url: "invalid" },
    { url: url + "?token=" + token }, { url: url + "#" }, { url: url.replace("//", "//user:pass@") },
    { project: "a/../b" }, { project: "a//b" }, { project: 0 }, { project: null }, { project: "a/b?user=1" },
    { token: "" }, { token: token + "\r\nX-Test: true" }, { tokenEnv: "bad-name" }, { tokenEnv: "UNSET_" + process.pid },
  ]) await assert.rejects(pollGitLab({ ...s.config, ...fields }), publicError);
  assert.equal(s.requests.length, 0);
  s.add(2);
  await assert.rejects(s.review({ iid: "../user" }), publicError);
  const localhost = { ...s.config, url: url.replace("127.0.0.1", "localhost") };
  const result = await pollGitLab(localhost);
  assert.deepEqual(result.events, []);
  for (const fields of [{ sequence: -1 }, { active: [] }, { active: { "2": {} } }, { through: "invalid" }])
    await assert.rejects(pollGitLab(localhost, { ...result.cursor, ...fields }), publicError);
});

test("redirects, HTTP failures, malformed data, disconnects and excessive responses fail safely", async t => {
  const s = await gitlab(t);
  s.add(1);
  const event = await s.event();
  for (const response of [
    { status: 302, headers: { Location: s.config.url + "trap" } },
    { status: 307, headers: { Location: s.config.url + "trap" } },
    { status: 401 }, { status: 403 }, { status: 404 }, { status: 429 }, { status: 500 },
    { raw: confidential + token }, { body: { id: 0 } }, { raw: " ".repeat(4 * 1024 * 1024 + 1) }, { disconnect: true },
  ]) {
    s.mock = call => call.path === "/gitlab/api/v4/user" ? response : null;
    await assert.rejects(s.poll(), publicError);
  }
  s.mock = call => call.path === "/1/diffs" ? { status: 308, headers: { Location: s.config.url + "trap" } } : null;
  await assert.rejects(s.review(event), publicError);
  assert.ok(!s.requests.some(call => call.url.includes("trap")));
  s.mock = null;
  s.mrs[0].web_url = "https://invalid.example/-/merge_requests/1";
  await assert.rejects(s.event(), publicError);
});

// src/validate.js
var KINDS = ["ai_notes", "notes", "pagestrokes", "annotations", "book", "position", "cover"];
var KIND_SET = new Set(KINDS);
var DEFAULT_LIMITS = {
  maxFiles: 400,
  maxFileBytes: 20 * 1024 * 1024,
  // Sách (file .epub/.pdf/…) riêng cap — request body Workers ≤ 100MB nên 80MB an toàn
  maxBookBytes: 80 * 1024 * 1024,
  maxTotalBytes: 250 * 1024 * 1024,
  maxNameBytes: 200,
  // Ảnh bìa cho Trang tổng/web: nhỏ (client gửi kèm khi publish)
  maxCoverBytes: 200 * 1024,
  maxCreatesPerDay: 30,
  maxPutsPerDay: 500,
  // Tải công khai (web /v1/pub) — rate-limit theo IP
  maxDlPerDay: 300,
  // Owner Sync: TÍNH THEO TỪNG MÁY (nhiều máy cùng nhà dùng chung IP công cộng —
  // nếu tính theo IP thì 2 máy cộng dồn và bị 429 oan). 120 gói/máy/ngày là rất rộng.
  maxOwnerCreatesPerDay: 120,
  maxOwnerPutsPerDay: 800,
  ttlSeconds: 172800
  // 48h
};
var UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
var SHA256_RE = /^[0-9a-f]{64}$/;
var MD5_RE = /^[0-9a-f]{32}$/;
var CONTROL_RE = /[\u0000-\u001f\u007f]/;
var encoder = new TextEncoder();
function utf8Bytes(s) {
  return encoder.encode(s).length;
}
function isUuidV4(value) {
  return typeof value === "string" && UUID_V4_RE.test(value);
}
function isSha256Hex(value) {
  return typeof value === "string" && SHA256_RE.test(value);
}
function isMd5Hex(value) {
  return typeof value === "string" && MD5_RE.test(value);
}
function isTokenHex(value) {
  return typeof value === "string" && SHA256_RE.test(value);
}
function normHex(value) {
  return typeof value === "string" ? value.toLowerCase() : value;
}
function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function limitsFromEnv(env = {}) {
  return {
    maxFiles: num(env.MAX_FILES, DEFAULT_LIMITS.maxFiles),
    maxFileBytes: num(env.MAX_FILE_MB, DEFAULT_LIMITS.maxFileBytes / 1024 / 1024) * 1024 * 1024,
    maxBookBytes: num(env.MAX_BOOK_MB, DEFAULT_LIMITS.maxBookBytes / 1024 / 1024) * 1024 * 1024,
    maxTotalBytes: num(env.MAX_TOTAL_MB, DEFAULT_LIMITS.maxTotalBytes / 1024 / 1024) * 1024 * 1024,
    maxNameBytes: DEFAULT_LIMITS.maxNameBytes,
    maxCoverBytes: num(env.MAX_COVER_KB, DEFAULT_LIMITS.maxCoverBytes / 1024) * 1024,
    maxDlPerDay: num(env.MAX_DL_PER_DAY, DEFAULT_LIMITS.maxDlPerDay),
    maxCreatesPerDay: num(env.MAX_CREATES_PER_DAY, DEFAULT_LIMITS.maxCreatesPerDay),
    maxPutsPerDay: num(env.MAX_PUTS_PER_DAY, DEFAULT_LIMITS.maxPutsPerDay),
    maxOwnerCreatesPerDay: num(
      env.MAX_OWNER_CREATES_PER_DAY,
      DEFAULT_LIMITS.maxOwnerCreatesPerDay
    ),
    maxOwnerPutsPerDay: num(
      env.MAX_OWNER_PUTS_PER_DAY,
      DEFAULT_LIMITS.maxOwnerPutsPerDay
    ),
    ttlSeconds: Number.isFinite(Number(env.INBOX_TTL_SECONDS)) ? Math.max(0, Number(env.INBOX_TTL_SECONDS)) : DEFAULT_LIMITS.ttlSeconds
  };
}
function cleanText(value, maxBytes = 200) {
  if (typeof value !== "string") return "";
  const s = value.replace(CONTROL_RE, "").trim();
  if (s.length === 0) return "";
  return utf8Bytes(s) > maxBytes ? "" : s;
}
function safeName(name, maxBytes = DEFAULT_LIMITS.maxNameBytes) {
  if (typeof name !== "string") return { ok: false, reason: "name_type" };
  const n = name.trim();
  if (n.length === 0) return { ok: false, reason: "name_empty" };
  if (n === "." || n === "..") return { ok: false, reason: "name_dots" };
  if (n.includes("/") || n.includes("\\")) return { ok: false, reason: "name_slash" };
  if (CONTROL_RE.test(n)) return { ok: false, reason: "name_control" };
  if (utf8Bytes(n) > maxBytes) return { ok: false, reason: "name_too_long" };
  return { ok: true, name: n };
}
function validateManifest(raw, lim = DEFAULT_LIMITS) {
  const errors = [];
  const push = (e) => errors.push(e);
  const done = () => ({ ok: errors.length === 0, errors, manifest: errors.length === 0 ? manifest : null });
  let manifest = null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    push("body");
    return done();
  }
  if (raw.v !== 1) push("v");
  const from = raw.from && typeof raw.from === "object" ? raw.from : null;
  const deviceId = from ? cleanText(from.device_id, 128) : "";
  if (!from || deviceId.length === 0) push("from.device_id");
  const label = from ? cleanText(from.label, 100) : "";
  const app = from ? cleanText(from.app, 64) : "";
  const scope = {};
  if (!raw.scope || typeof raw.scope !== "object" || Array.isArray(raw.scope)) {
    push("scope");
  } else {
    for (const k of KINDS) {
      const v = raw.scope[k];
      if (v !== void 0 && typeof v !== "boolean") push("scope." + k);
      scope[k] = v === true;
    }
    if (!KINDS.some((k) => scope[k])) push("scope_empty");
  }
  const files = [];
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    push("files");
  } else if (raw.files.length > lim.maxFiles) {
    push("files_too_many");
  } else {
    const seen = /* @__PURE__ */ new Set();
    let total = 0;
    for (let i = 0; i < raw.files.length; i++) {
      const f = raw.files[i];
      const at = "files[" + i + "]";
      if (!f || typeof f !== "object" || Array.isArray(f)) {
        push(at);
        continue;
      }
      const kind = f.kind;
      if (!KIND_SET.has(kind)) {
        push(at + ".kind");
        continue;
      }
      if (scope[kind] !== true) {
        push(at + ".kind_not_in_scope");
        continue;
      }
      const nm = safeName(f.name, lim.maxNameBytes);
      if (!nm.ok) {
        push(at + "." + nm.reason);
        continue;
      }
      const isBook = kind === "book";
      const isCover = kind === "cover";
      const sizeCap = isBook ? lim.maxBookBytes : isCover ? lim.maxCoverBytes : lim.maxFileBytes;
      const size = f.size;
      if (!Number.isInteger(size) || size < 1 || size > sizeCap) {
        push(at + ".size");
        continue;
      }
      if (isCover && !/\.(jpe?g|png|webp)$/i.test(nm.name)) {
        push(at + ".name_ext");
        continue;
      }
      let sha = null;
      if (isBook) {
        if (f.sha256 !== void 0 && f.sha256 !== null && f.sha256 !== "") {
          if (!isSha256Hex(f.sha256)) {
            push(at + ".sha256");
            continue;
          }
          sha = f.sha256;
        }
      } else {
        if (!isSha256Hex(f.sha256)) {
          push(at + ".sha256");
          continue;
        }
        sha = f.sha256;
      }
      let bookMd5 = null;
      let bookKeyKind = null;
      let bookTitle = "";
      if (kind === "ai_notes" || isCover) {
        if (f.book_md5 !== void 0 && f.book_md5 !== null) push(at + ".book_md5_unexpected");
      } else {
        if (!isMd5Hex(f.book_md5)) {
          push(at + ".book_md5");
          continue;
        }
        bookMd5 = f.book_md5;
        const kk = f.book_key_kind === void 0 ? "content" : f.book_key_kind;
        if (kk !== "content" && kk !== "filename") {
          push(at + ".book_key_kind");
          continue;
        }
        bookKeyKind = kk;
        bookTitle = cleanText(f.book_title, 200);
      }
      const key = kind === "ai_notes" || isCover ? kind + "\0" + nm.name : kind + "\0" + bookMd5;
      if (seen.has(key)) {
        push(at + ".duplicate");
        continue;
      }
      seen.add(key);
      total += size;
      files.push({
        index: files.length + 1,
        name: nm.name,
        kind,
        size,
        sha256: sha,
        book_md5: bookMd5,
        book_key_kind: bookKeyKind,
        book_title: bookTitle
      });
    }
    if (files.length === 0) push("files_empty");
    if (total > lim.maxTotalBytes) push("total_too_large");
    if (raw.total_bytes !== void 0 && raw.total_bytes !== total) push("total_mismatch");
    manifest = {
      v: 1,
      from: { device_id: deviceId, label, app },
      scope,
      files,
      total_bytes: total
    };
  }
  if (errors.length === 0 && manifest === null) push("body");
  return done();
}
function validateRegister(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["body"], register: null };
  }
  const deviceId = normHex(cleanText(raw.device_id, 128));
  if (!isUuidV4(deviceId)) errors.push("device_id");
  const label = raw.label === void 0 || raw.label === null ? "" : cleanText(raw.label, 100);
  if (raw.label && !label) errors.push("label");
  const token = normHex(raw.token);
  if (!isTokenHex(token)) errors.push("token");
  return {
    ok: errors.length === 0,
    errors,
    register: errors.length === 0 ? { device_id: deviceId, label, token } : null
  };
}
function validateOwnerCreate(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["body"], create: null };
  }
  const deviceId = normHex(cleanText(raw.device_id, 128));
  if (!isUuidV4(deviceId)) errors.push("device_id");
  const token = normHex(raw.token);
  if (!isTokenHex(token)) errors.push("token");
  const label = raw.label === void 0 || raw.label === null ? "" : cleanText(raw.label, 100);
  if (raw.label && !label) errors.push("label");
  return {
    ok: errors.length === 0,
    errors,
    create: errors.length === 0 ? { device_id: deviceId, token, label } : null
  };
}
function validateOwnerRegister(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["body"], register: null };
  }
  const ownerId = normHex(cleanText(raw.owner_id, 128));
  if (!isUuidV4(ownerId)) errors.push("owner_id");
  const secret = normHex(raw.owner_secret);
  if (!isTokenHex(secret)) errors.push("owner_secret");
  const deviceId = normHex(cleanText(raw.device_id, 128));
  if (!isUuidV4(deviceId)) errors.push("device_id");
  const token = normHex(raw.token);
  if (!isTokenHex(token)) errors.push("token");
  const label = raw.label === void 0 || raw.label === null ? "" : cleanText(raw.label, 100);
  if (raw.label && !label) errors.push("label");
  return {
    ok: errors.length === 0,
    errors,
    register: errors.length === 0 ? { owner_id: ownerId, owner_secret: secret, device_id: deviceId, token, label } : null
  };
}
function manifestPart(raw, lim, errors) {
  const check = validateManifest(raw && raw.manifest, lim);
  if (!check.ok) {
    for (const e of check.errors) errors.push("manifest." + e);
    return null;
  }
  return check.manifest;
}
function validateSend(raw, lim = DEFAULT_LIMITS) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["body"], to_device: "", manifest: null };
  }
  const toDevice = normHex(cleanText(raw.to_device, 128));
  if (!isUuidV4(toDevice)) errors.push("to_device");
  const manifest = manifestPart(raw, lim, errors);
  return {
    ok: errors.length === 0,
    errors,
    to_device: errors.length === 0 ? toDevice : "",
    manifest
  };
}
function validatePublish(raw, lim = DEFAULT_LIMITS) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["body"], title: "", note: "", manifest: null };
  }
  const title = typeof raw.title === "string" ? cleanText(raw.title, 200) : "";
  if (title.length === 0) errors.push("title");
  let note = "";
  if (raw.note !== void 0 && raw.note !== null && raw.note !== "") {
    note = cleanText(raw.note, 1e3);
    if (note.length === 0) errors.push("note");
  }
  const manifest = manifestPart(raw, lim, errors);
  return {
    ok: errors.length === 0,
    errors,
    title: errors.length === 0 ? title : "",
    note: errors.length === 0 ? note : "",
    manifest
  };
}

// src/files.js
function parseSplitMeta(t) {
  if (typeof t !== "string" || t.slice(0, 2) !== "S|") return null;
  const p = t.split("|");
  if (p.length !== 7) return null;
  const [, name, size, sha, md5, i, n] = p;
  const total = Number(size);
  const idx = Number(i);
  const cnt = Number(n);
  if (!name || !Number.isFinite(total) || total <= 0) return null;
  if (!/^[0-9a-f]{64}$/.test(sha)) return null;
  if (!Number.isInteger(idx) || !Number.isInteger(cnt) || idx < 1 || cnt < 1 || idx > cnt) {
    return null;
  }
  return { name, size: total, sha, md5, index: idx, count: cnt };
}
function resolveBookPlan(files, indexParam) {
  const books = (files || []).filter((f) => f && f.kind === "book");
  if (books.length === 0) return { error: "no_book" };
  if (indexParam !== void 0 && indexParam !== null && indexParam !== "") {
    const want = Number(indexParam);
    const f = books.find((b) => Number(b.index) === want);
    if (!f) return { error: "bad_index" };
    if (parseSplitMeta(f.book_title)) return { error: "part_not_whole" };
    return { plan: { name: f.name, sha: f.sha256 || null, size: Number(f.size), files: [f] } };
  }
  const parts = books.filter((f) => parseSplitMeta(f.book_title));
  if (parts.length > 0) {
    const metas = parts.map((f) => parseSplitMeta(f.book_title));
    const whole = metas[0];
    const same = metas.every(
      (m) => m.sha === whole.sha && m.count === whole.count && m.name === whole.name
    );
    if (!same) return { error: "mixed_split" };
    const seen = new Set(metas.map((m) => m.index));
    if (seen.size !== whole.count) return { error: "parts_incomplete" };
    const ordered = parts.map((f, k) => ({ f, m: metas[k] })).sort((a, b) => a.m.index - b.m.index).map((x) => x.f);
    return {
      plan: { name: whole.name, sha: whole.sha, size: whole.size, parts: whole.count, files: ordered }
    };
  }
  if (books.length === 1) {
    const f = books[0];
    return { plan: { name: f.name, sha: f.sha256 || null, size: Number(f.size), files: [f] } };
  }
  return { error: "ambiguous" };
}
function concatStreams(streams) {
  let i = 0;
  let reader = null;
  return new ReadableStream({
    async pull(controller) {
      for (; ; ) {
        if (!reader) {
          if (i >= streams.length) {
            controller.close();
            return;
          }
          reader = streams[i++].getReader();
        }
        const step = await reader.read();
        if (step.done) {
          try {
            reader.releaseLock();
          } catch {
          }
          reader = null;
          continue;
        }
        controller.enqueue(step.value);
        return;
      }
    },
    cancel(reason) {
      try {
        if (reader && reader.cancel) reader.cancel(reason);
      } catch {
      }
    }
  });
}
function downloadHeaders(name, size, sha) {
  const fallback = String(name || "book").replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "_");
  const headers = {
    "content-type": "application/octet-stream",
    "content-length": String(size),
    "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name || "book")}`,
    "cache-control": "no-store"
  };
  if (sha) headers["x-sha256"] = sha;
  return headers;
}

// src/manifest.js
function summarize(files) {
  const counts = { ai_notes: 0, notes: 0, pagestrokes: 0, annotations: 0, book: 0, position: 0, cover: 0 };
  const books = /* @__PURE__ */ new Set();
  let bytes = 0;
  for (const f of files || []) {
    if (counts[f.kind] !== void 0) counts[f.kind] += 1;
    bytes += Number(f.size) || 0;
    if (f.book_md5) books.add(f.book_md5);
  }
  return { ...counts, books: books.size, bytes };
}
function publicManifest(row) {
  const m = typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest;
  return {
    v: 1,
    id: row.id,
    from: {
      label: m.from.label || "",
      device_id8: String(m.from.device_id || "").slice(0, 8),
      app: m.from.app || ""
    },
    scope: m.scope,
    files: (m.files || []).map((f) => ({
      index: f.index,
      name: f.name,
      kind: f.kind,
      size: f.size,
      sha256: f.sha256,
      book_md5: f.book_md5,
      book_key_kind: f.book_key_kind,
      book_title: f.book_title
    })),
    counts: summarize(m.files),
    total_bytes: m.total_bytes,
    created_at: row.created_at,
    expires_at: row.expires_at,
    status: row.status,
    title: row.title || null,
    note: row.note || null,
    is_public: Number(row.is_public || 0) === 1,
    to_device8: row.to_device ? String(row.to_device).slice(0, 8) : null
  };
}
function bookSummary(files) {
  const out = [];
  const splits = /* @__PURE__ */ new Map();
  for (const f of files || []) {
    if (!f || f.kind !== "book") continue;
    const meta = parseSplitMeta(f.book_title);
    if (meta) {
      let g = splits.get(meta.sha);
      if (!g) {
        g = { name: meta.name, size: meta.size, count: meta.count, have: /* @__PURE__ */ new Set() };
        splits.set(meta.sha, g);
      }
      g.have.add(meta.index);
      continue;
    }
    out.push({ name: f.name, size: Number(f.size) || 0, parts: 1, split: false });
  }
  for (const g of splits.values()) {
    out.push({ name: g.name, size: g.size, parts: g.count, have: g.have.size, split: true });
  }
  return out;
}
function coverOf(files) {
  const c = (files || []).find((f) => f && f.kind === "cover");
  return c ? { index: c.index, name: c.name, size: Number(c.size) || 0 } : null;
}
function listItem(row) {
  const m = typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest;
  return {
    id: row.id,
    title: row.title || null,
    note: row.note || null,
    from: {
      label: m.from && m.from.label || "",
      device_id8: String(m.from && m.from.device_id || "").slice(0, 8),
      app: m.from && m.from.app || ""
    },
    counts: summarize(m.files),
    books: bookSummary(m.files),
    cover: coverOf(m.files),
    file_count: Number(row.file_count || 0),
    total_bytes: Number(row.total_bytes || 0),
    created_at: row.created_at,
    expires_at: row.expires_at,
    is_public: Number(row.is_public || 0) === 1
  };
}
function verifyUploads(files, objects) {
  const errors = [];
  const byIndex = /* @__PURE__ */ new Map();
  for (const o of objects || []) {
    const m = /\/f\/(\d+)$/.exec(o.key);
    if (!m) {
      errors.push("unexpected_object");
      continue;
    }
    byIndex.set(Number(m[1]), o);
  }
  if (byIndex.size !== (files || []).length) errors.push("count_mismatch");
  for (const f of files || []) {
    const o = byIndex.get(f.index);
    if (!o) {
      errors.push("missing:" + f.index);
      continue;
    }
    if (Number(o.size) !== Number(f.size)) {
      errors.push("size:" + f.index);
      continue;
    }
    if (f.kind === "book" && !f.sha256) continue;
    const sha = o.customMetadata && o.customMetadata.sha256;
    if (sha && sha !== f.sha256) errors.push("sha:" + f.index);
  }
  return errors;
}

// src/store.js
function objectKey(id, index) {
  return "inbox/" + id + "/f/" + index;
}
function prefixKey(id) {
  return "inbox/" + id + "/f/";
}
function partsPrefix(id, index) {
  return "inbox/" + id + "/p/" + (index == null ? "" : index + "/");
}
async function putPart(env, id, index, n, bytes) {
  await env.INBOX.put(partsPrefix(id, index) + String(n).padStart(5, "0"), bytes, {
    httpMetadata: { contentType: "application/octet-stream" }
  });
}
async function listParts(env, id, index) {
  const out = [];
  let cursor;
  const prefix = partsPrefix(id, index);
  for (; ; ) {
    const res = await env.INBOX.list({ prefix, cursor });
    out.push(...res.objects || []);
    if (!res.truncated) break;
    cursor = res.cursor;
  }
  out.sort((a, b) => String(a.key).localeCompare(String(b.key)));
  return out;
}
async function deleteParts(env, id, index) {
  const parts = await listParts(env, id, index);
  for (const p of parts) await env.INBOX.delete(p.key);
  return parts.length;
}
async function createInbox(env, manifest, now, ttlSeconds, target = {}) {
  const id = crypto.randomUUID();
  const expiresAt = now + ttlSeconds;
  await env.DB.prepare(
    "INSERT INTO inbox (id, from_device, from_label, scope, manifest, file_count, total_bytes, created_at, expires_at, status, to_device, is_public, title, note, to_owner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)"
  ).bind(
    id,
    manifest.from.device_id,
    manifest.from.label || "",
    JSON.stringify(manifest.scope),
    JSON.stringify(manifest),
    manifest.files.length,
    manifest.total_bytes,
    now,
    expiresAt,
    target.to_device || null,
    target.is_public ? 1 : 0,
    target.title || null,
    target.note || null,
    target.to_owner || null
  ).run();
  return { id, expires_at: expiresAt };
}
async function getInbox(env, id) {
  return env.DB.prepare("SELECT * FROM inbox WHERE id = ?").bind(id).first();
}
async function putObject(env, id, index, bytes, sha256) {
  await env.INBOX.put(objectKey(id, index), bytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { sha256, index: String(index) }
  });
}
async function listObjects(env, id) {
  const out = [];
  let cursor;
  for (; ; ) {
    const res = await env.INBOX.list({ prefix: prefixKey(id), cursor });
    out.push(...res.objects || []);
    if (!res.truncated) break;
    cursor = res.cursor;
  }
  return out;
}
async function getObject(env, id, index) {
  return env.INBOX.get(objectKey(id, index));
}
async function deleteObjects(env, id) {
  const objects = await listObjects(env, id);
  for (const o of objects) await env.INBOX.delete(o.key);
  let cursor;
  let removed = objects.length;
  const prefix = "inbox/" + id + "/p/";
  for (; ; ) {
    const res = await env.INBOX.list({ prefix, cursor });
    for (const o of res.objects || []) {
      await env.INBOX.delete(o.key);
      removed++;
    }
    if (!res.truncated) break;
    cursor = res.cursor;
  }
  return removed;
}
async function markPending(env, id) {
  const res = await env.DB.prepare(
    "UPDATE inbox SET status = 'pending' WHERE id = ? AND status = 'open'"
  ).bind(id).run();
  return Number(res?.meta?.changes || 0) > 0;
}
async function finishInbox(env, id, status, deviceId, now) {
  await env.DB.prepare(
    "UPDATE inbox SET status = ?, accepted_by = ?, accepted_at = ? WHERE id = ?"
  ).bind(status, deviceId || null, now, id).run();
}
async function touchDevice(env, deviceId, label, field, now) {
  const sent = field === "sent" ? 1 : 0;
  const received = field === "received" ? 1 : 0;
  await env.DB.prepare(
    "INSERT INTO devices (device_id, label, first_seen, last_seen, sent, received) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET label = COALESCE(NULLIF(excluded.label, ''), devices.label), last_seen = excluded.last_seen, sent = devices.sent + excluded.sent, received = devices.received + excluded.received"
  ).bind(deviceId, label || "", now, now, sent, received).run();
}
async function getDevice(env, deviceId) {
  return env.DB.prepare("SELECT * FROM devices WHERE device_id = ?").bind(deviceId).first();
}
async function createOwner(env, ownerId, secretHash, createdBy, now) {
  await env.DB.prepare(
    "INSERT INTO owners (owner_id, secret_hash, created_at, created_by) VALUES (?, ?, ?, ?)"
  ).bind(ownerId, secretHash, now, createdBy || null).run();
}
async function getOwner(env, ownerId) {
  return env.DB.prepare("SELECT * FROM owners WHERE owner_id = ?").bind(ownerId).first();
}
async function upsertOwnerDevice(env, ownerId, deviceId, label, tokenHash, now) {
  const row = await getDevice(env, deviceId);
  if (row && row.token_hash && row.token_hash !== tokenHash) {
    return { error: "token_mismatch" };
  }
  if (row && row.owner_id && row.owner_id !== ownerId) {
    return { error: "device_other_owner" };
  }
  if (row) {
    await env.DB.prepare(
      "UPDATE devices SET owner_id = ?, token_hash = ?, label = COALESCE(NULLIF(?, ''), label), last_seen = ?, last_used = ? WHERE device_id = ?"
    ).bind(ownerId, tokenHash, label || "", now, now, deviceId).run();
  } else {
    await env.DB.prepare(
      "INSERT INTO devices (device_id, label, first_seen, last_seen, sent, received, token_hash, owner_id, last_used) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)"
    ).bind(deviceId, label || "", now, now, tokenHash, ownerId, now).run();
  }
  return { ok: true };
}
async function touchLastUsed(env, deviceId, now) {
  await env.DB.prepare("UPDATE devices SET last_used = ?, last_seen = ? WHERE device_id = ?").bind(now, now, deviceId).run();
}
async function listOwnerDevices(env, ownerId) {
  const res = await env.DB.prepare(
    "SELECT device_id, label, first_seen, last_used, sent, received FROM devices WHERE owner_id = ? ORDER BY last_used DESC"
  ).bind(ownerId).all();
  return res.results || [];
}
async function listOwnerMailbox(env, ownerId, deviceId, now, limit = 50) {
  const res = await env.DB.prepare(
    "SELECT * FROM inbox WHERE to_owner = ? AND status = 'pending' AND expires_at > ? AND id NOT IN (SELECT pkg_id FROM owner_acks WHERE device_id = ?) ORDER BY created_at ASC LIMIT ?"
  ).bind(ownerId, now, deviceId, limit).all();
  return res.results || [];
}
async function ownerAck(env, pkgId, deviceId, now) {
  await env.DB.prepare(
    "INSERT INTO owner_acks (pkg_id, device_id, at) VALUES (?, ?, ?) ON CONFLICT(pkg_id, device_id) DO NOTHING"
  ).bind(pkgId, deviceId, now).run();
}
async function registerDevice(env, deviceId, label, tokenHash, now) {
  const row = await getDevice(env, deviceId);
  if (row && row.token_hash && row.token_hash !== tokenHash) {
    return { error: "token_mismatch" };
  }
  if (row) {
    await env.DB.prepare(
      "UPDATE devices SET token_hash = ?, label = COALESCE(NULLIF(?, ''), label), last_seen = ? WHERE device_id = ?"
    ).bind(tokenHash, label || "", now, deviceId).run();
  } else {
    await env.DB.prepare(
      "INSERT INTO devices (device_id, label, first_seen, last_seen, sent, received, token_hash) VALUES (?, ?, ?, ?, 0, 0, ?)"
    ).bind(deviceId, label || "", now, now, tokenHash).run();
  }
  return { ok: true };
}
async function listMailbox(env, deviceId, now, limit = 50) {
  const res = await env.DB.prepare(
    "SELECT * FROM inbox WHERE to_device = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT ?"
  ).bind(deviceId, now, limit).all();
  return res.results || [];
}
async function listShelf(env, now, offset = 0, limit = 20) {
  const res = await env.DB.prepare(
    "SELECT * FROM inbox WHERE is_public = 1 AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT ? OFFSET ?"
  ).bind(now, limit, offset).all();
  return res.results || [];
}
async function getRate(env, day, ipHash) {
  const row = await env.DB.prepare("SELECT n FROM rate WHERE day = ? AND ip = ?").bind(day, ipHash).first();
  return Number(row?.n ?? 0);
}
async function bumpRate(env, day, ipHash, add) {
  const row = await env.DB.prepare(
    "INSERT INTO rate (day, ip, n) VALUES (?, ?, ?) ON CONFLICT(day, ip) DO UPDATE SET n = n + excluded.n RETURNING n"
  ).bind(day, ipHash, add).first();
  return Number(row?.n ?? add);
}
async function cleanupExpired(env, now) {
  await env.DB.prepare(
    "DELETE FROM inbox WHERE id IN (SELECT id FROM inbox WHERE expires_at < ? LIMIT 20)"
  ).bind(now).run();
  await env.DB.prepare(
    "DELETE FROM owner_acks WHERE pkg_id NOT IN (SELECT id FROM inbox)"
  ).run();
}
function utcDay(now) {
  return new Date(now * 1e3).toISOString().slice(0, 10);
}

// src/web.js
var SHELF_PAGE = 20;
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function humanSize(n) {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + " MB";
  if (b >= 1024) return Math.round(b / 1024) + " KB";
  return b + " B";
}
function fmtDate(unix) {
  try {
    return new Date((Number(unix) || 0) * 1e3).toISOString().slice(0, 16).replace("T", " ");
  } catch {
    return "";
  }
}
function hoursLeft(now, expires) {
  const h = Math.max(0, Math.round(((Number(expires) || 0) - now) / 3600));
  return h + " gi\u1EDD";
}
var CSS = `
:root{--fg:#111;--bg:#faf9f5;--mut:#666;--line:#ddd}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,system-ui,"Segoe UI",Roboto,sans-serif}
header{border-bottom:1px solid var(--line);padding:14px 16px;display:flex;gap:10px;align-items:center;justify-content:space-between}
header a{color:var(--fg);text-decoration:none;font-weight:700;font-size:18px}
main{max-width:980px;margin:0 auto;padding:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:14px}
.card{background:#fff;border:1px solid var(--line);border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
.card .cov{aspect-ratio:3/4;background:#eee url("/chiase/placeholder.svg") center/contain no-repeat}
.card .cov img{width:100%;height:100%;object-fit:cover;display:block}
.card .in{padding:10px}
.card b{display:block;font-size:15px;line-height:1.3;margin-bottom:4px}
.mut{color:var(--mut);font-size:13px}
.btn{display:inline-block;margin-top:8px;padding:8px 14px;border:1px solid var(--fg);border-radius:8px;text-decoration:none;color:var(--fg);font-weight:600}
.btn:hover{background:var(--fg);color:var(--bg)}
.meta{display:flex;gap:14px;flex-wrap:wrap;margin:8px 0 16px}
.detail{display:flex;gap:18px;flex-wrap:wrap}
.detail .cov{width:220px;aspect-ratio:3/4;background:#eee;border:1px solid var(--line);border-radius:10px;overflow:hidden}
.detail .cov img{width:100%;height:100%;object-fit:cover;display:block}
ul.books{margin:6px 0 0;padding-left:18px}
footer{max-width:980px;margin:24px auto;padding:0 16px 32px;color:var(--mut);font-size:13px}
a.plain{color:inherit}
`.trim();
function page(title, body) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex">
<style>${CSS}</style></head><body>
<header><a href="/chiase">Kho S\xE1ch \xB7 Trang t\u1ED5ng</a>
<span class="mut">Chia s\u1EBB 48 gi\u1EDD</span></header>
<main>${body}</main>
<footer>Trang t\u1ED5ng c\u1ED9ng \u0111\u1ED3ng \u2014 d\u1EEF li\u1EC7u t\u1EF1 \u0111\u1ED9ng h\u1EBFt h\u1EA1n sau 48 gi\u1EDD. T\u1EA3i s\xE1ch v\u1EC1 m\xE1y \u0111\u1ECDc,
ho\u1EB7c d\xF9ng menu <b>\u0110\u1ED3ng b\u1ED9</b> trong \u1EE9ng d\u1EE5ng Kho S\xE1ch.</footer>
</body></html>`;
}
function notFound(msg = "Kh\xF4ng t\xECm th\u1EA5y trang.") {
  return new Response(page("Kh\xF4ng t\xECm th\u1EA5y", `<h1>404</h1><p>${esc(msg)}</p>
<p><a class="btn" href="/chiase">V\u1EC1 Trang t\u1ED5ng</a></p>`), {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
}
function html(body, status = 200, cacheSeconds = 30) {
  if (body instanceof Response) return body;
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": `public, max-age=${cacheSeconds}`
    }
  });
}
async function renderList(env, now, offset) {
  const rows = await listShelf(env, now, offset, SHELF_PAGE + 1);
  const hasNext = rows.length > SHELF_PAGE;
  const pageRows = rows.slice(0, SHELF_PAGE);
  const cards = pageRows.map((row) => {
    const it = listItem(row);
    const book = it.books && it.books[0] || { name: it.title || "G\xF3i d\u1EEF li\u1EC7u", size: it.total_bytes };
    const title = it.title || book.name;
    const cover = it.cover ? `<img src="/chiase/c/${esc(it.id)}" alt="${esc(book.name)}" loading="lazy">` : "";
    return `<div class="card"><a class="cov" href="/chiase/b/${esc(it.id)}">${cover}</a>
<div class="in"><b><a class="plain" href="/chiase/b/${esc(it.id)}">${esc(title)}</a></b>
<div class="mut">${esc(book.name)} \xB7 ${esc(humanSize(book.size))}${book.parts > 1 ? ` \xB7 ${book.parts} ph\u1EA7n` : ""}</div>
<div class="mut">${esc(it.from.label || "\u1EA8n danh")} \xB7 c\xF2n ${esc(it.id ? hoursLeft(now, it.expires_at) : "")}</div>
<a class="btn" href="/chiase/d/${esc(it.id)}">T\u1EA3i v\u1EC1</a></div></div>`;
  }).join("");
  const empty = `<p class="mut">Trang t\u1ED5ng \u0111ang tr\u1ED1ng \u2014 h\xE3y chia s\u1EBB t\u1EEB \u1EE9ng d\u1EE5ng Kho S\xE1ch.</p>`;
  const pager = [];
  if (offset > 0) pager.push(`<a class="btn" href="/chiase?offset=${Math.max(0, offset - SHELF_PAGE)}">\u2190 Tr\u01B0\u1EDBc</a>`);
  if (hasNext) pager.push(`<a class="btn" href="/chiase?offset=${offset + SHELF_PAGE}">Sau \u2192</a>`);
  return page(
    "Trang t\u1ED5ng \xB7 Kho S\xE1ch",
    `<h1>S\xE1ch \u0111ang chia s\u1EBB</h1><p class="mut">${pageRows.length} g\xF3i \xB7 h\u1EBFt h\u1EA1n sau 48 gi\u1EDD</p>
<div class="grid">${cards || empty}</div>
<p>${pager.join(" ")}</p>`
  );
}
async function renderDetail(env, id, now) {
  const row = await getInbox(env, id);
  if (!row || Number(row.is_public || 0) !== 1 || row.status !== "pending" || Number(row.expires_at) <= now) {
    return notFound("G\xF3i kh\xF4ng t\u1ED3n t\u1EA1i ho\u1EB7c \u0111\xE3 h\u1EBFt h\u1EA1n.");
  }
  const it = listItem(row);
  const manifest = typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest;
  const plan = resolveBookPlan(manifest.files);
  const cover = it.cover ? `<img src="/chiase/c/${esc(id)}" alt="B\xECa">` : "";
  const books = (it.books || []).map((b) => `<li>${esc(b.name)} \xB7 ${esc(humanSize(b.size))}${b.parts > 1 ? ` \xB7 ${b.parts} ph\u1EA7n` : ""}</li>`).join("");
  return page(it.title || "Chi ti\u1EBFt s\xE1ch", `<p><a href="/chiase">\u2190 Trang t\u1ED5ng</a></p>
<div class="detail"><div class="cov">${cover}</div><div style="flex:1;min-width:260px">
<h1 style="margin-top:0">${esc(it.title || plan.plan && plan.plan.name || "G\xF3i d\u1EEF li\u1EC7u")}</h1>
${it.note ? `<p>${esc(it.note)}</p>` : ""}
<div class="meta"><span class="mut">Ng\u01B0\u1EDDi chia s\u1EBB: ${esc(it.from.label || "\u1EA8n danh")}</span>
<span class="mut">H\u1EBFt h\u1EA1n: ${esc(fmtDate(it.expires_at))} (c\xF2n ${esc(hoursLeft(now, it.expires_at))})</span></div>
${books ? `<ul class="books">${books}</ul>` : ""}
<p>${plan.plan ? `<a class="btn" href="/chiase/d/${esc(id)}">T\u1EA3i s\xE1ch (${esc(humanSize(plan.plan.size))})</a>` : `<span class="mut">Kh\xF4ng c\xF3 s\xE1ch trong g\xF3i n\xE0y.</span>`}</p>
<p class="mut">G\xF3i c\xF2n: ${esc(String(it.counts.notes || 0))} ghi ch\xFA \xB7 ${esc(String(it.counts.pagestrokes || 0))} b\u1EA3n v\u1EBD \xB7 ${esc(String(it.counts.position || 0))} v\u1ECB tr\xED \u0111\u1ECDc</p>
</div></div>`, 200, 30);
}
async function serveCover(env, id, now) {
  const row = await getInbox(env, id);
  if (!row || Number(row.is_public || 0) !== 1 || row.status !== "pending" || Number(row.expires_at) <= now) {
    return notFound("B\xECa kh\xF4ng t\u1ED3n t\u1EA1i.");
  }
  const manifest = typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest;
  const c = coverOf(manifest.files);
  if (!c) return notFound("G\xF3i kh\xF4ng c\xF3 b\xECa.");
  const obj = await getObject(env, id, c.index);
  if (!obj) return notFound("B\xECa kh\xF4ng t\u1ED3n t\u1EA1i.");
  const ext = (/\.([a-z0-9]+)$/i.exec(c.name) || [])[1] || "jpg";
  const types = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
  return new Response(obj.body, {
    status: 200,
    headers: {
      "content-type": types[ext.toLowerCase()] || "application/octet-stream",
      "content-length": String(obj.size || c.size || 0),
      "cache-control": "public, max-age=3600"
    }
  });
}
async function handleWeb(request, env, now, url) {
  if (String(env.WEB_ENABLED || "0") !== "1") return notFound("Trang web ch\u01B0a b\u1EADt.");
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "chiase") return notFound();
  if (parts.length === 1) {
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0) || 0);
    return html(await renderList(env, now, offset));
  }
  if (parts.length === 2 && parts[1] === "placeholder.svg") {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400" viewBox="0 0 300 400">
<rect width="300" height="400" fill="#efeee9"/><rect x="60" y="120" width="180" height="160" fill="none" stroke="#bbb" stroke-width="6"/>
<line x1="60" y1="160" x2="240" y2="160" stroke="#bbb" stroke-width="6"/></svg>`;
    return new Response(svg, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
  }
  if (parts.length === 3 && parts[1] === "b") return html(await renderDetail(env, parts[2], now));
  if (parts.length === 3 && parts[1] === "d") {
    const row = await getInbox(env, parts[2]);
    if (!row || Number(row.is_public || 0) !== 1 || row.status !== "pending" || Number(row.expires_at) <= now) {
      return notFound("G\xF3i kh\xF4ng t\u1ED3n t\u1EA1i ho\u1EB7c \u0111\xE3 h\u1EBFt h\u1EA1n.");
    }
    return Response.redirect(`${url.origin}/v1/pub/${parts[2]}/book`, 302);
  }
  if (parts.length === 3 && parts[1] === "c") return await serveCover(env, parts[2], now);
  return notFound();
}

// src/crypto.js
var encoder2 = new TextEncoder();
function toBytes(input) {
  if (typeof input === "string") return encoder2.encode(input);
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new Error("sha256Hex: unsupported input");
}
async function sha256Hex(input) {
  const bytes = toBytes(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hashIp(ip, salt) {
  return sha256Hex(String(ip || "") + ":" + String(salt || ""));
}

// src/index.js
var VERSION = "2.5.0";
var MAX_BODY_BYTES = 1024 * 1024;
var SHELF_PAGE2 = 20;
function json(data, status = 200, extraHeaders = null) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(data), { status, headers });
}
function fail(code, message, status = 400, extra = {}) {
  return json({ error: code, message, ...extra }, status);
}
async function readJson(request) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BODY_BYTES) return { error: "too_large" };
  let text;
  try {
    text = await request.text();
  } catch {
    return { error: "invalid_json" };
  }
  if (text.length > MAX_BODY_BYTES) return { error: "too_large" };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: "invalid_json" };
  }
}
function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "127.0.0.1";
}
function isExpired(row, now) {
  return Number(row.expires_at) <= now;
}
function goneReason(row, now) {
  if (!row) return "unknown";
  if (isExpired(row, now)) return "expired";
  if (row.status === "accepted") return "accepted";
  if (row.status === "rejected") return "rejected";
  if (row.status !== "pending") return "not_ready";
  return null;
}
async function checkToken(env, deviceId, token) {
  deviceId = normHex(deviceId);
  token = normHex(token);
  if (!isUuidV4(deviceId) || !isTokenHex(token)) return false;
  const row = await getDevice(env, deviceId);
  if (!row || !row.token_hash) return false;
  return row.token_hash === await sha256Hex(token);
}
var worker = {
  async fetch(request, env, ctx) {
    const now = Math.floor(Date.now() / 1e3);
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return fail("invalid", "bad url", 400);
    }
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const parts = path.split("/").filter(Boolean);
    try {
      if (parts[0] !== "v1") return await handleWeb(request, env, now, url);
      if (parts.length === 2 && parts[1] === "health") {
        if (request.method !== "GET") return fail("method", "GET only", 405);
        return json({ ok: true, version: VERSION, now });
      }
      if (parts[1] === "pub" && parts.length === 4 && parts[3] === "book") {
        if (request.method !== "GET") return fail("method", "GET only", 405);
        return await handleGetBook(request, env, now, { id: parts[2], publicOnly: true });
      }
      if (parts.length === 2 && parts[1] === "register") {
        if (request.method !== "POST") return fail("method", "POST only", 405);
        return await handleRegister(request, env, now);
      }
      if (parts.length === 2 && parts[1] === "send") {
        if (request.method !== "POST") return fail("method", "POST only", 405);
        return await handleSend(request, env, ctx, now, false);
      }
      if (parts.length === 2 && parts[1] === "publish") {
        if (request.method !== "POST") return fail("method", "POST only", 405);
        return await handleSend(request, env, ctx, now, true);
      }
      if (parts.length === 2 && parts[1] === "mailbox") {
        if (request.method !== "GET") return fail("method", "GET only", 405);
        return await handleMailbox(url, env, now);
      }
      if (parts.length === 2 && parts[1] === "shelf") {
        if (request.method !== "GET") return fail("method", "GET only", 405);
        return await handleShelf(url, env, now);
      }
      if (parts.length === 3 && parts[1] === "owner") {
        if (parts[2] === "create") {
          if (request.method !== "POST") return fail("method", "POST only", 405);
          return await handleOwnerCreate(request, env, now);
        }
        if (parts[2] === "register") {
          if (request.method !== "POST") return fail("method", "POST only", 405);
          return await handleOwnerRegister(request, env, now);
        }
        if (parts[2] === "push") {
          if (request.method !== "POST") return fail("method", "POST only", 405);
          return await handleOwnerPush(request, env, ctx, now);
        }
        if (parts[2] === "mailbox") {
          if (request.method !== "GET") return fail("method", "GET only", 405);
          return await handleOwnerMailbox(url, env, now);
        }
        if (parts[2] === "devices") {
          if (request.method !== "GET") return fail("method", "GET only", 405);
          return await handleOwnerDevices(url, env, now);
        }
      }
      if (parts[1] !== "pkg" || parts.length < 3) {
        return fail("not_found", "unknown endpoint", 404);
      }
      const id = parts[2];
      if (!isUuidV4(id)) return fail("gone", "unknown package", 404);
      if (parts.length === 4 && parts[3] === "book") {
        if (request.method !== "GET") return fail("method", "GET only", 405);
        return await handleGetBook(request, env, now, { id, publicOnly: false });
      }
      if (parts.length === 3) {
        if (request.method !== "GET") return fail("method", "GET only", 405);
        return await handleGetManifest(env, id, now);
      }
      if (parts.length === 7 && parts[3] === "f" && parts[5] === "part") {
        if (request.method !== "PUT") return fail("method", "PUT only", 405);
        const index = Number(parts[4]);
        const n = Number(parts[6]);
        if (!Number.isInteger(index) || index < 1 || !Number.isInteger(n) || n < 1 || n > 2e3) {
          return fail("invalid", "bad part", 400);
        }
        return await handlePutPart(request, env, id, index, n, now);
      }
      if (parts.length === 6 && parts[3] === "f" && parts[5] === "finish") {
        if (request.method !== "POST") return fail("method", "POST only", 405);
        const index = Number(parts[4]);
        if (!Number.isInteger(index) || index < 1) return fail("invalid", "bad index", 400);
        return await handleFinishParts(request, env, id, index, now);
      }
      if (parts.length === 5 && parts[3] === "f") {
        const index = Number(parts[4]);
        if (!Number.isInteger(index) || index < 1) return fail("invalid", "bad index", 400);
        if (request.method === "PUT") return await handlePutFile(request, env, id, index, now);
        if (request.method === "GET") return await handleGetFile(env, id, index, now);
        return fail("method", "PUT or GET only", 405);
      }
      if (parts.length === 4 && parts[3] === "commit") {
        if (request.method !== "POST") return fail("method", "POST only", 405);
        return await handleCommit(env, id, now);
      }
      if (parts.length === 4 && parts[3] === "ack") {
        if (request.method !== "POST") return fail("method", "POST only", 405);
        return await handleAck(request, env, id, now);
      }
      if (parts.length === 4 && parts[3] === "owner-ack") {
        if (request.method !== "POST") return fail("method", "POST only", 405);
        return await handleOwnerAck(request, env, id, now);
      }
      return fail("not_found", "unknown endpoint", 404);
    } catch (e) {
      console.error("syncbox: unhandled", String(e && e.message || e).slice(0, 200));
      return fail("server", "internal error", 500);
    }
  }
};
async function rateCreate(request, env, maxN, add, bucket = "") {
  const day = utcDay(Math.floor(Date.now() / 1e3));
  const ipHash = await hashIp(clientIp(request), env.RATE_SALT || "syncbox-v1") + bucket;
  const n = await bumpRate(env, day, ipHash, add);
  if (n > maxN) return fail("rate_limited", "too many requests today", 429);
  return null;
}
async function handleRegister(request, env, now) {
  const lim = limitsFromEnv(env);
  const parsed = await readJson(request);
  if (parsed.error === "too_large") return fail("too_large", "body too large", 413);
  if (parsed.error) return fail("invalid", "bad json", 400);
  const check = validateRegister(parsed.value);
  if (!check.ok) return fail("invalid", "register invalid", 400, { details: check.errors });
  const limited = await rateCreate(request, env, lim.maxCreatesPerDay, 1, "|reg");
  if (limited) return limited;
  const tokenHash = await sha256Hex(check.register.token);
  const res = await registerDevice(
    env,
    check.register.device_id,
    check.register.label,
    tokenHash,
    now
  );
  if (res.error === "token_mismatch") {
    return fail("forbidden", "device already registered with another token", 403, {
      reason: "token_mismatch"
    });
  }
  return json({ ok: true, device_id: check.register.device_id });
}
async function handleSend(request, env, ctx, now, isPublic) {
  const lim = limitsFromEnv(env);
  const parsed = await readJson(request);
  if (parsed.error === "too_large") return fail("too_large", "manifest too large", 413);
  if (parsed.error) return fail("invalid", "bad json", 400);
  const check = isPublic ? validatePublish(parsed.value, lim) : validateSend(parsed.value, lim);
  if (!check.ok) return fail("invalid", "payload invalid", 400, { details: check.errors });
  const manifest = check.manifest;
  const limited = await rateCreate(request, env, lim.maxCreatesPerDay, 1);
  if (limited) return limited;
  const limitedPuts = await rateCreate(request, env, lim.maxPutsPerDay, manifest.files.length, "|put");
  if (limitedPuts) return limitedPuts;
  const created = await createInbox(env, manifest, now, lim.ttlSeconds, {
    to_device: isPublic ? null : check.to_device,
    is_public: isPublic ? 1 : 0,
    title: isPublic ? check.title : null,
    note: isPublic ? check.note : null
  });
  await touchDevice(env, manifest.from.device_id, manifest.from.label, "sent", now);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(cleanupExpired(env, now).catch(() => {
    }));
  }
  return json(
    {
      id: created.id,
      put: "/v1/pkg/" + created.id + "/f/",
      expires_at: created.expires_at,
      counts: summarize(manifest.files)
    },
    201
  );
}
async function handleMailbox(url, env, now) {
  const deviceId = normHex(String(url.searchParams.get("device") || ""));
  const token = normHex(String(url.searchParams.get("token") || ""));
  if (!isUuidV4(deviceId)) return fail("invalid", "bad device", 400, { details: ["device"] });
  if (!isTokenHex(token)) return fail("invalid", "bad token", 400, { details: ["token"] });
  if (!await checkToken(env, deviceId, token)) {
    return fail("forbidden", "token mismatch", 403, { reason: "forbidden" });
  }
  const rows = await listMailbox(env, deviceId, now);
  return json({ items: rows.map(listItem), count: rows.length });
}
async function handleShelf(url, env, now) {
  const offset = Math.max(0, Number(url.searchParams.get("offset") || 0) || 0);
  const rows = await listShelf(env, now, offset, SHELF_PAGE2);
  const items = rows.map(listItem);
  return json({
    items,
    count: items.length,
    next_offset: items.length === SHELF_PAGE2 ? offset + SHELF_PAGE2 : null
  });
}
async function handlePutFile(request, env, id, index, now) {
  const lim = limitsFromEnv(env);
  const row = await getInbox(env, id);
  if (!row) return fail("gone", "unknown package", 404);
  if (isExpired(row, now)) return fail("gone", "expired", 404, { reason: "expired" });
  if (row.status !== "open") return fail("already", "package is locked", 409);
  const manifest = JSON.parse(row.manifest);
  const file = (manifest.files || [])[index - 1];
  if (!file) return fail("invalid", "index out of range", 400);
  const isBook = file.kind === "book";
  const sizeCap = isBook ? lim.maxBookBytes : lim.maxFileBytes;
  const declaredLen = Number(request.headers.get("content-length") || 0);
  if (declaredLen > sizeCap) return fail("too_large", "file too large", 413);
  let bytes;
  try {
    bytes = await request.arrayBuffer();
  } catch {
    return fail("invalid", "cannot read body", 400);
  }
  if (bytes.byteLength > sizeCap) return fail("too_large", "file too large", 413);
  if (bytes.byteLength !== Number(file.size)) {
    return fail("size_or_hash_mismatch", "size mismatch", 409, { expected: file.size });
  }
  let actual = "";
  if (isBook && !file.sha256) {
    actual = "";
  } else {
    const headerSha = String(request.headers.get("x-sha256") || "").toLowerCase();
    if (!isSha256Hex(headerSha)) return fail("invalid", "missing x-sha256", 400);
    if (headerSha !== file.sha256) return fail("size_or_hash_mismatch", "sha mismatch", 409);
    actual = await sha256Hex(bytes);
    if (actual !== file.sha256) return fail("size_or_hash_mismatch", "sha mismatch", 409);
  }
  const day = utcDay(now);
  const ipHash = await hashIp(clientIp(request), env.RATE_SALT || "syncbox-v1") + "|put";
  const puts = await bumpRate(env, day, ipHash, 1);
  if (puts > lim.maxPutsPerDay) return fail("rate_limited", "too many uploads today", 429);
  await putObject(env, id, index, bytes, actual);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
var PART_MAX_BYTES = 2 * 1024 * 1024;
var ASSEMBLE_MAX_BYTES = 64 * 1024 * 1024;
async function handlePutPart(request, env, id, index, n, now) {
  const lim = limitsFromEnv(env);
  const row = await getInbox(env, id);
  if (!row) return fail("gone", "unknown package", 404);
  if (isExpired(row, now)) return fail("gone", "expired", 404, { reason: "expired" });
  if (row.status !== "open") return fail("already", "package is locked", 409);
  const manifest = JSON.parse(row.manifest);
  const file = (manifest.files || [])[index - 1];
  if (!file) return fail("invalid", "index out of range", 400);
  const len = Number(request.headers.get("content-length") || 0);
  if (!Number.isFinite(len) || len <= 0 || len > PART_MAX_BYTES) {
    return fail("invalid", "bad part size", 400);
  }
  let bytes;
  try {
    bytes = new Uint8Array(await request.arrayBuffer());
  } catch {
    return fail("invalid", "cannot read body", 400);
  }
  if (bytes.byteLength !== len) return fail("invalid", "short body", 400);
  const day = utcDay(now);
  const ipHash = await hashIp(clientIp(request), env.RATE_SALT || "syncbox-v1") + "|put";
  const puts = await bumpRate(env, day, ipHash, 1);
  if (puts > lim.maxPutsPerDay) return fail("rate_limited", "too many uploads today", 429);
  await putPart(env, id, index, n, bytes);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
async function handleFinishParts(request, env, id, index, now) {
  const row = await getInbox(env, id);
  if (!row) return fail("gone", "unknown package", 404);
  if (isExpired(row, now)) return fail("gone", "expired", 404, { reason: "expired" });
  if (row.status !== "open") return fail("already", "package is locked", 409);
  const manifest = JSON.parse(row.manifest);
  const file = (manifest.files || [])[index - 1];
  if (!file) return fail("invalid", "index out of range", 400);
  const parts = await listParts(env, id, index);
  if (parts.length === 0) return fail("invalid", "no parts", 400);
  let total = 0;
  for (const p of parts) total += Number(p.size || 0);
  if (total !== Number(file.size)) {
    return fail("size_or_hash_mismatch", "size mismatch", 409, { expected: file.size, got: total });
  }
  if (total > ASSEMBLE_MAX_BYTES) return fail("too_large", "too large to assemble", 413);
  const chunks = [];
  for (const p of parts) {
    const obj = await env.INBOX.get(p.key);
    if (!obj) return fail("gone", "part missing", 404);
    chunks.push(new Uint8Array(await obj.arrayBuffer()));
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.length;
  }
  let actual = "";
  const isBookNoSha = file.kind === "book" && !file.sha256;
  if (!isBookNoSha) {
    const headerSha = String(request.headers.get("x-sha256") || "").toLowerCase();
    if (isSha256Hex(headerSha) && headerSha !== file.sha256) {
      return fail("size_or_hash_mismatch", "sha mismatch", 409);
    }
    actual = await sha256Hex(buf);
    if (actual !== file.sha256) return fail("size_or_hash_mismatch", "sha mismatch", 409);
  }
  await putObject(env, id, index, buf, actual);
  await deleteParts(env, id, index);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
async function handleCommit(env, id, now) {
  const row = await getInbox(env, id);
  if (!row) return fail("gone", "unknown package", 404);
  if (isExpired(row, now)) return fail("gone", "expired", 404, { reason: "expired" });
  if (row.status !== "open") return fail("already", "package is locked", 409);
  const manifest = JSON.parse(row.manifest);
  const objects = await listObjects(env, id);
  const errors = verifyUploads(manifest.files, objects);
  if (errors.length > 0) return fail("incomplete", "upload incomplete", 409, { details: errors });
  const ok = await markPending(env, id);
  if (!ok) return fail("already", "package is locked", 409);
  return json({
    id,
    expires_at: row.expires_at,
    counts: summarize(manifest.files),
    bytes: manifest.total_bytes
  });
}
async function handleGetManifest(env, id, now) {
  const row = await getInbox(env, id);
  const reason = goneReason(row, now);
  if (reason) return fail("gone", "package unavailable", 404, { reason });
  return json(publicManifest(row));
}
async function handleGetFile(env, id, index, now) {
  const row = await getInbox(env, id);
  const reason = goneReason(row, now);
  if (reason) return fail("gone", "package unavailable", 404, { reason });
  const manifest = JSON.parse(row.manifest);
  if (!(manifest.files || [])[index - 1]) return fail("invalid", "index out of range", 400);
  const object = await getObject(env, id, index);
  if (!object) return fail("gone", "file missing", 404, { reason: "missing" });
  const headers = {
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
    "cache-control": "no-store"
  };
  if (object.httpEtag) headers.etag = object.httpEtag;
  const sha = object.customMetadata && object.customMetadata.sha256;
  if (sha) headers["x-sha256"] = sha;
  return new Response(object.body, { status: 200, headers });
}
async function handleGetBook(request, env, now, opts) {
  const id = String(opts && opts.id || "");
  if (!isUuidV4(id)) return fail("invalid", "bad id", 400);
  const row = await getInbox(env, id);
  const reason = goneReason(row, now);
  if (reason) return fail("gone", "package unavailable", 404, { reason });
  if (opts.publicOnly) {
    if (Number(row.is_public || 0) !== 1 || row.status !== "pending") {
      return fail("forbidden", "not public", 403, { reason: "not_public" });
    }
    const lim = limitsFromEnv(env);
    const day = utcDay(now);
    const ipHash = await hashIp(clientIp(request), env.RATE_SALT || "syncbox-v1") + "|dl";
    const dl = await bumpRate(env, day, ipHash, 1);
    if (dl > lim.maxDlPerDay) return fail("rate_limited", "too many downloads today", 429);
  }
  const manifest = JSON.parse(row.manifest);
  const indexParam = new URL(request.url).searchParams.get("index");
  const resolved = resolveBookPlan(manifest.files, indexParam);
  if (resolved.error) {
    const status = resolved.error === "no_book" || resolved.error === "bad_index" ? 404 : 409;
    return fail(resolved.error, "book not available", status);
  }
  const plan = resolved.plan;
  const bodies = [];
  let total = 0;
  for (const f of plan.files) {
    const obj = await getObject(env, id, f.index);
    if (!obj) return fail("gone", "file missing", 404, { reason: "missing" });
    bodies.push(obj.body);
    total += Number(obj.size || 0);
  }
  const size = plan.files.length > 1 ? total : Number(plan.files[0].size) || total;
  const stream = bodies.length === 1 ? bodies[0] : concatStreams(bodies);
  return new Response(stream, { status: 200, headers: downloadHeaders(plan.name, size, plan.sha) });
}
async function handleAck(request, env, id, now) {
  const row = await getInbox(env, id);
  if (!row) return fail("gone", "unknown package", 404);
  if (isExpired(row, now)) return fail("gone", "expired", 404, { reason: "expired" });
  if (row.status !== "pending") return fail("already", "already handled", 409, { status: row.status });
  if (!row.to_device || Number(row.is_public || 0) === 1) {
    return fail("forbidden", "not a mailbox package", 403, { reason: "not_mailbox" });
  }
  const parsed = await readJson(request);
  if (parsed.error) return fail("invalid", "bad json", 400);
  const action = parsed.value && parsed.value.action;
  if (action !== "accept" && action !== "reject") {
    return fail("invalid", "action must be accept|reject", 400);
  }
  const deviceId = normHex(String(parsed.value && parsed.value.device_id || "").slice(0, 128));
  const token = normHex(String(parsed.value && parsed.value.token || ""));
  if (deviceId !== row.to_device || !await checkToken(env, deviceId, token)) {
    return fail("forbidden", "token mismatch", 403, { reason: "forbidden" });
  }
  await finishInbox(env, id, action === "accept" ? "accepted" : "rejected", deviceId, now);
  await deleteObjects(env, id);
  if (action === "accept") {
    await touchDevice(env, deviceId, "", "received", now);
  }
  return json({ ok: true, action });
}
function randomHex32() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function checkOwnerDevice(env, ownerId, deviceId, token) {
  if (!isUuidV4(ownerId) || !isUuidV4(deviceId) || !isTokenHex(token)) return null;
  const dev = await getDevice(env, deviceId);
  if (!dev || !dev.token_hash || dev.owner_id !== ownerId) return null;
  if (dev.token_hash !== await sha256Hex(token)) return null;
  return dev;
}
async function handleOwnerCreate(request, env, now) {
  const lim = limitsFromEnv(env);
  const parsed = await readJson(request);
  if (parsed.error === "too_large") return fail("too_large", "body too large", 413);
  if (parsed.error) return fail("invalid", "bad json", 400);
  const check = validateOwnerCreate(parsed.value);
  if (!check.ok) return fail("invalid", "payload invalid", 400, { details: check.errors });
  const limited = await rateCreate(request, env, lim.maxCreatesPerDay, 1, "|own");
  if (limited) return limited;
  const existed = await getDevice(env, check.create.device_id);
  if (existed && existed.owner_id) {
    return fail("conflict", "device already in a group", 409, { reason: "device_other_owner" });
  }
  const ownerId = crypto.randomUUID();
  const secret = randomHex32();
  await createOwner(env, ownerId, await sha256Hex(secret), check.create.device_id, now);
  const res = await upsertOwnerDevice(
    env,
    ownerId,
    check.create.device_id,
    check.create.label,
    await sha256Hex(check.create.token),
    now
  );
  if (res.error) return fail("forbidden", res.error, 403, { reason: res.error });
  return json({ ok: true, owner_id: ownerId, owner_secret: secret }, 201);
}
async function handleOwnerRegister(request, env, now) {
  const lim = limitsFromEnv(env);
  const parsed = await readJson(request);
  if (parsed.error === "too_large") return fail("too_large", "body too large", 413);
  if (parsed.error) return fail("invalid", "bad json", 400);
  const check = validateOwnerRegister(parsed.value);
  if (!check.ok) return fail("invalid", "payload invalid", 400, { details: check.errors });
  const limited = await rateCreate(request, env, lim.maxCreatesPerDay, 1, "|own");
  if (limited) return limited;
  const owner = await getOwner(env, check.register.owner_id);
  if (!owner) return fail("gone", "owner unknown", 404, { reason: "unknown" });
  if (owner.secret_hash !== await sha256Hex(check.register.owner_secret)) {
    return fail("forbidden", "owner secret mismatch", 403, { reason: "secret_mismatch" });
  }
  const res = await upsertOwnerDevice(
    env,
    check.register.owner_id,
    check.register.device_id,
    check.register.label,
    await sha256Hex(check.register.token),
    now
  );
  if (res.error) return fail("forbidden", res.error, 403, { reason: res.error });
  return json({ ok: true, owner_id: check.register.owner_id });
}
async function handleOwnerPush(request, env, ctx, now) {
  const lim = limitsFromEnv(env);
  const parsed = await readJson(request);
  if (parsed.error === "too_large") return fail("too_large", "manifest too large", 413);
  if (parsed.error) return fail("invalid", "bad json", 400);
  const v = parsed.value || {};
  const ownerId = normHex(String(v.owner_id || ""));
  const deviceId = normHex(String(v.device_id || ""));
  const token = normHex(String(v.token || ""));
  const dev = await checkOwnerDevice(env, ownerId, deviceId, token);
  if (!dev) return fail("forbidden", "not in group", 403, { reason: "forbidden" });
  const check = validatePublish(v, lim);
  if (!check.ok) return fail("invalid", "payload invalid", 400, { details: check.errors });
  const day = utcDay(now);
  const ipHash = await hashIp(clientIp(request), env.RATE_SALT || "syncbox-v1");
  const devKey = ipHash + "|dev:" + deviceId;
  const putsKey = devKey + "|put";
  if (await getRate(env, day, devKey) + 1 > lim.maxOwnerCreatesPerDay) {
    return fail("rate_limited", "too many owner pushes today", 429);
  }
  if (await getRate(env, day, putsKey) + check.manifest.files.length > lim.maxOwnerPutsPerDay) {
    return fail("rate_limited", "too many owner uploads today", 429);
  }
  const created = await createInbox(env, check.manifest, now, lim.ttlSeconds, {
    to_owner: ownerId,
    is_public: 0,
    title: check.title,
    note: check.note
  });
  await bumpRate(env, day, devKey, 1);
  await bumpRate(env, day, putsKey, check.manifest.files.length);
  await touchDevice(env, deviceId, dev.label || "", "sent", now);
  await touchLastUsed(env, deviceId, now);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(cleanupExpired(env, now).catch(() => {
    }));
  }
  return json(
    {
      id: created.id,
      put: "/v1/pkg/" + created.id + "/f/",
      expires_at: created.expires_at,
      counts: summarize(check.manifest.files)
    },
    201
  );
}
async function handleOwnerMailbox(url, env, now) {
  const ownerId = normHex(String(url.searchParams.get("owner_id") || ""));
  const deviceId = normHex(String(url.searchParams.get("device_id") || ""));
  const token = normHex(String(url.searchParams.get("token") || ""));
  if (!isUuidV4(ownerId)) return fail("invalid", "bad owner_id", 400, { details: ["owner_id"] });
  const dev = await checkOwnerDevice(env, ownerId, deviceId, token);
  if (!dev) return fail("forbidden", "not in group", 403, { reason: "forbidden" });
  await touchLastUsed(env, deviceId, now);
  const rows = await listOwnerMailbox(env, ownerId, deviceId, now);
  return json({ items: rows.map(listItem), count: rows.length, now });
}
async function handleOwnerDevices(url, env, now) {
  const ownerId = normHex(String(url.searchParams.get("owner_id") || ""));
  const deviceId = normHex(String(url.searchParams.get("device_id") || ""));
  const token = normHex(String(url.searchParams.get("token") || ""));
  if (!isUuidV4(ownerId)) return fail("invalid", "bad owner_id", 400, { details: ["owner_id"] });
  const dev = await checkOwnerDevice(env, ownerId, deviceId, token);
  if (!dev) return fail("forbidden", "not in group", 403, { reason: "forbidden" });
  await touchLastUsed(env, deviceId, now);
  const rows = await listOwnerDevices(env, ownerId);
  const items = rows.map((r) => ({
    device_id8: String(r.device_id || "").slice(0, 8),
    label: r.label || "",
    first_seen: Number(r.first_seen || 0),
    last_used: Number(r.last_used || 0),
    sent: Number(r.sent || 0),
    received: Number(r.received || 0)
  }));
  return json({ items, count: items.length, now });
}
async function handleOwnerAck(request, env, id, now) {
  const row = await getInbox(env, id);
  if (!row) return fail("gone", "unknown package", 404);
  if (!row.to_owner) return fail("forbidden", "not an owner package", 403, { reason: "not_owner" });
  if (isExpired(row, now)) return fail("gone", "expired", 404, { reason: "expired" });
  const parsed = await readJson(request);
  if (parsed.error) return fail("invalid", "bad json", 400);
  const ownerId = normHex(String(parsed.value && parsed.value.owner_id || ""));
  const deviceId = normHex(String(parsed.value && parsed.value.device_id || ""));
  const token = normHex(String(parsed.value && parsed.value.token || ""));
  if (ownerId !== row.to_owner) return fail("forbidden", "owner mismatch", 403, { reason: "forbidden" });
  const dev = await checkOwnerDevice(env, ownerId, deviceId, token);
  if (!dev) return fail("forbidden", "not in group", 403, { reason: "forbidden" });
  await ownerAck(env, id, deviceId, now);
  await touchDevice(env, deviceId, dev.label || "", "received", now);
  await touchLastUsed(env, deviceId, now);
  return json({ ok: true });
}
var index_default = worker;
export {
  index_default as default,
  worker
};

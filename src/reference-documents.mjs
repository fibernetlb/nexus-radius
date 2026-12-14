import { createHash } from 'node:crypto';

export const REFERENCE_DOCUMENTS_SCHEMA = `
CREATE TABLE reference_document_content(
 document_id TEXT PRIMARY KEY REFERENCES reference_user_documents(id) ON DELETE CASCADE,
 ciphertext TEXT NOT NULL,
 media_type TEXT NOT NULL CHECK(media_type IN ('image/jpeg','image/png','application/pdf')),
 size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 1048576),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),
 content_revision INTEGER NOT NULL DEFAULT 0 CHECK(content_revision>=0),
 created_by TEXT NOT NULL REFERENCES operators(id),updated_by TEXT NOT NULL REFERENCES operators(id),
 created_at TEXT NOT NULL,updated_at TEXT NOT NULL
);
`;

const FILE_MAX = 1024 * 1024, USER_MAX = 8 * FILE_MAX, GLOBAL_MAX = 64 * FILE_MAX, DOCUMENT_MAX = 32;
const TYPES = new Set(['image/jpeg', 'image/png', 'application/pdf']);
const KINDS = new Set(['id_front', 'id_back', 'residence', 'connection']);
const suffixes = { 'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'], 'application/pdf': ['.pdf'] };
const failDefault = (status, message) => { throw Object.assign(new Error(message), { status }); };

export function createReferenceDocuments(ctx) {
  const { db, box, tx, audit, check, iso = () => new Date().toISOString(), randomId, fail = failDefault } = ctx;
  const get = ctx.get || ((sql, ...args) => db.prepare(sql).get(...args));
  const all = ctx.all || ((sql, ...args) => db.prepare(sql).all(...args));
  const run = ctx.run || ((sql, ...args) => db.prepare(sql).run(...args));
  if (ctx.documentBudgetBytes !== undefined && (!Number.isSafeInteger(ctx.documentBudgetBytes) || ctx.documentBudgetBytes < 1)) throw new Error('Document storage budget must be a positive integer number of raw bytes');
  const budget = Math.min(ctx.documentBudgetBytes ?? GLOBAL_MAX, GLOBAL_MAX);
  const notice = `Files are encrypted in the database. Limits: 1 MiB per file, 8 MiB retained per user, 32 active documents per user and ${budget.toLocaleString()} retained raw content bytes for this server (64 MiB maximum). Archiving retains encrypted content and does not free storage. Only the latest replacement content is retained.`;
  const limits = Object.freeze({ max_file_bytes: FILE_MAX, max_user_bytes: USER_MAX, max_user_documents: DOCUMENT_MAX, max_global_bytes: budget, budget_basis: 'retained_raw_content_bytes', archived_content_retained: true, replacement_history: 'latest_content_only', download_only: true });
  function object(body, allowed) { if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype || Object.keys(body).some(key => !allowed.includes(key))) fail(400, 'Unsupported document field'); }
  function id(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) fail(400, 'Invalid document or user identifier'); return value; }
  function text(value, label, max, empty = true, multiline = false) { const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/; if (typeof value !== 'string' || value.length > max || controls.test(value) || !empty && !value.trim()) fail(400, `${label} must be printable text of at most ${max} characters`); return value.trim(); }
  function tableExists(name) { return !!get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name); }
  function currentActor(actor, method, path) {
    check?.(actor);
    const stored = actor && typeof actor.id === 'string' && get('SELECT id,role,reseller_id,status FROM operators WHERE id=?', actor.id);
    if (!stored || stored.status !== 'active' || !['admin', 'reseller'].includes(stored.role)) fail(401, 'Sign in to continue');
    if (stored.role === 'reseller' && (!stored.reseller_id || get('SELECT status FROM resellers WHERE id=?', stored.reseller_id)?.status !== 'active')) fail(401, 'This reseller account is disabled');
    const mutation = !['GET', 'HEAD'].includes(method);
    const linked = tableExists('reference_operator_access') && get('SELECT operator_id FROM reference_operator_access WHERE operator_id=?', stored.id);
    if (mutation && (actor.read_only === true || linked)) fail(403, 'This account is read-only; document changes are not permitted');
    // The central authorizer owns live readonly view grants. This module never
    // grants a view merely because the caller supplied a read_only flag.
    const authorize = ctx.authorizeRequest || ctx.service?.authorizeApi;
    if (typeof authorize === 'function') return authorize(actor, method, '/api/reference' + path);
    if (linked || actor.read_only === true) fail(403, 'Document reads for a restricted account require the central authorizer');
    return { ...actor, ...stored };
  }
  function subscriber(actor, subscriberId) { const row = get('SELECT id,reseller_id FROM subscribers WHERE id=?', id(subscriberId)); if (!row || actor.role !== 'admin' && row.reseller_id !== actor.reseller_id) fail(404, 'User not found'); return row; }
  function documentRow(actor, subscriberId, documentId, includeArchived = false) { const sub = subscriber(actor, subscriberId), row = get('SELECT * FROM reference_user_documents WHERE id=? AND subscriber_id=?' + (includeArchived ? '' : ' AND deleted_at IS NULL'), id(documentId), sub.id); if (!row) fail(404, 'Document not found'); return row; }
  function filename(value, type) {
    const name = text(value, 'Filename', 160, false);
    if (/[\x00-\x1f\x7f\\/:*?"<>|]/.test(name) || /^[.]/.test(name) || /[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) || !suffixes[type]?.some(extension => name.toLowerCase().endsWith(extension))) fail(400, 'Use a simple .jpg, .jpeg, .png or .pdf filename matching the file type');
    return name;
  }
  function downloadName(value, type, documentId) { try { return filename(value, type); } catch { return `document-${documentId}${suffixes[type][0]}`; } }
  function decode(value) {
    if (typeof value !== 'string') fail(400, 'Supply canonical base64 document data');
    if (value.length > 4 * Math.ceil(FILE_MAX / 3)) fail(413, 'A document file may be at most 1 MiB');
    if (!value.length || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) fail(400, 'Supply canonical base64 document data without a data URL');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length > FILE_MAX) fail(413, 'A document file may be at most 1 MiB');
    if (!bytes.length || bytes.toString('base64') !== value) fail(400, 'Document base64 is not canonical');
    return bytes;
  }
  function sniff(bytes, declared) {
    let detected;
    if (bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      if (!width || !height || width > 12000 || height > 12000 || width * height > 50000000) fail(400, 'PNG dimensions exceed the supported image limit');
      let position = 8, data = false, ended = false;
      while (position + 12 <= bytes.length) { const size = bytes.readUInt32BE(position), kind = bytes.toString('ascii', position + 4, position + 8); if (size > FILE_MAX || position + size + 12 > bytes.length || !/^[A-Za-z]{4}$/.test(kind)) fail(400, 'PNG chunk structure is invalid'); if (kind === 'IDAT' && size) data = true; position += size + 12; if (kind === 'IEND') { if (size || position !== bytes.length) fail(400, 'PNG contains invalid trailing data'); ended = true; break; } }
      if (!data || !ended) fail(400, 'PNG content is incomplete'); detected = 'image/png';
    } else if (bytes.length >= 12 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217) {
      // Check marker framing as well as magic so a prefixed HTML/executable
      // document is not accepted as an image. This is not a codec/malware scan.
      let position = 2, scanned = false, frame = false, ended = false;
      while (position < bytes.length) {
        if (scanned) { while (position < bytes.length && bytes[position] !== 255) position++; }
        if (bytes[position++] !== 255) fail(400, 'JPEG marker structure is invalid');
        while (bytes[position] === 255) position++;
        const marker = bytes[position++];
        if (scanned && (marker === 0 || marker >= 208 && marker <= 215)) continue;
        if (marker === 217) { if (!scanned || !frame || position !== bytes.length) fail(400, 'JPEG contains incomplete or trailing data'); ended = true; break; }
        if (marker === 216 || marker === undefined || position + 2 > bytes.length) fail(400, 'JPEG marker structure is invalid');
        const length = bytes.readUInt16BE(position); if (length < 2 || position + length > bytes.length) fail(400, 'JPEG segment is invalid');
        if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)) { if (length < 8) fail(400, 'JPEG frame is invalid'); const height = bytes.readUInt16BE(position + 3), width = bytes.readUInt16BE(position + 5); if (!width || !height || width > 12000 || height > 12000 || width * height > 50000000) fail(400, 'JPEG dimensions exceed the supported image limit'); frame = true; }
        position += length; if (marker === 218) { if (!frame || length < 6) fail(400, 'JPEG scan is invalid'); scanned = true; }
      }
      if (!ended) fail(400, 'JPEG content is incomplete');
      detected = 'image/jpeg';
    } else if (bytes.length >= 32 && /^%PDF-(?:1\.[0-7]|2\.0)(?:\r|\n|\s)/.test(bytes.subarray(0, 16).toString('latin1')) && /%%EOF\s*$/.test(bytes.subarray(-128).toString('latin1'))) {
      const names = bytes.toString('latin1').replace(/#([0-9a-f]{2})/ig, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      if (!/\b\d+\s+\d+\s+obj\b/.test(names) || !/\/Type\s*\/Catalog\b/.test(names) || !/\bstartxref\s+\d+\s+%%EOF\s*$/.test(names)) fail(400, 'PDF structure is incomplete');
      if (/\/(?:JavaScript|JS|Launch|OpenAction|AA|EmbeddedFile|RichMedia|XFA|SubmitForm|ImportData|GoToR|URI|ObjStm)\b|<\s*(?:script|html|svg)\b|<!doctype/i.test(names)) fail(400, 'Use a passive PDF without scripts, links, attachments or compressed object streams');
      detected = 'application/pdf';
    }
    if (!detected || !TYPES.has(declared) || detected !== declared) fail(415, 'File content must match JPEG, PNG or passive PDF; HTML, SVG and executable files are not accepted');
    return detected;
  }
  function content(body, before = {}) {
    const bytes = decode(body.base64), type = sniff(bytes, body.media_type);
    const metadata = { filename: filename(body.filename, type), media_type: type, size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), note: text(body.note ?? before.note ?? '', 'Document note', 1000, true, true), document_mode: body.document_mode ?? before.document_mode ?? 'individual', document_type: text(body.document_type ?? before.document_type ?? '', 'Document type', 80) };
    if (!['individual', 'company'].includes(metadata.document_mode)) fail(400, 'Choose Individual or Company document mode');
    return { bytes, metadata, base64: bytes.toString('base64') };
  }
  function storage(subscriberId, addedBytes, replacingBytes = 0) {
    const global = get('SELECT COALESCE(SUM(size_bytes),0) bytes FROM reference_document_content').bytes;
    const user = get('SELECT COALESCE(SUM(c.size_bytes),0) bytes FROM reference_document_content c JOIN reference_user_documents d ON d.id=c.document_id WHERE d.subscriber_id=?', subscriberId).bytes;
    if (!Number.isSafeInteger(global) || !Number.isSafeInteger(user) || global < 0 || user < 0) fail(503, 'Document storage requires operator review');
    if (user - replacingBytes + addedBytes > USER_MAX) fail(413, 'This user has reached the 8 MiB retained document limit; archiving does not free storage');
    if (global - replacingBytes + addedBytes > budget) fail(429, `The server document budget of ${budget.toLocaleString()} raw bytes is full; archiving does not free storage`);
  }
  function decorated(row) {
    const file = get('SELECT media_type,size_bytes,sha256,content_revision FROM reference_document_content WHERE document_id=?', row.id);
    const { ciphertext, ...safe } = row;
    return { ...safe, ...(file ? { media_type: file.media_type, size_bytes: file.size_bytes, sha256: file.sha256, content_revision: file.content_revision } : {}), has_content: Boolean(file), download_only: true };
  }
  function decorateMetadata(value) { if (Array.isArray(value)) return value.map(decorated); if (value && Array.isArray(value.items)) return { ...value, items: value.items.map(decorated), content_storage_supported: true, limits, notice }; return value; }
  function publicRow(row) { const { metadata_json, ...base } = row; return decorated({ ...base, ...JSON.parse(metadata_json) }); }
  function upload(actor, subscriberId, body) {
    object(body, ['kind','filename','media_type','base64','note','document_mode','document_type']);
    if (!KINDS.has(body.kind)) fail(400, 'Choose ID front, ID back, residence or connection document');
    const parsed = content(body);
    return tx(() => { const sub = subscriber(actor, subscriberId); if (get('SELECT COUNT(*) n FROM reference_user_documents WHERE subscriber_id=? AND deleted_at IS NULL', sub.id).n >= DOCUMENT_MAX) fail(429, 'This user has reached the 32 active document limit'); storage(sub.id, parsed.bytes.length); const documentId = randomId(), time = iso(); run('INSERT INTO reference_user_documents(id,subscriber_id,kind,metadata_json,revision,created_at,updated_at,deleted_at) VALUES(?,?,?,?,0,?,?,NULL)', documentId, sub.id, body.kind, JSON.stringify(parsed.metadata), time, time); run('INSERT INTO reference_document_content VALUES(?,?,?,?,?,0,?,?,?,?)', documentId, box.encrypt(parsed.base64), parsed.metadata.media_type, parsed.bytes.length, parsed.metadata.sha256, actor.id, actor.id, time, time); audit?.(actor, 'Document content uploaded', `Document ${documentId}; ${parsed.bytes.length} bytes; revision 0`, sub.reseller_id); return publicRow(get('SELECT * FROM reference_user_documents WHERE id=?', documentId)); });
  }
  function replace(actor, subscriberId, documentId, body) {
    object(body, ['revision','filename','media_type','base64','note','document_mode','document_type']);
    if (!Number.isSafeInteger(body.revision) || body.revision < 0) fail(428, 'Load the current document revision before replacing its content');
    return tx(() => { const before = documentRow(actor, subscriberId, documentId); if (before.revision !== body.revision) fail(409, 'Document changed; reload before replacing its content'); const parsed = content(body, JSON.parse(before.metadata_json)), previous = get('SELECT size_bytes,sha256,content_revision,created_by,created_at FROM reference_document_content WHERE document_id=?', before.id); storage(before.subscriber_id, parsed.bytes.length, previous?.size_bytes || 0); const time = iso(); const changed = run('UPDATE reference_user_documents SET metadata_json=?,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND deleted_at IS NULL', JSON.stringify(parsed.metadata), time, before.id, body.revision); if (Number(changed.changes) !== 1) fail(409, 'Document changed; reload before replacing its content'); run('INSERT INTO reference_document_content VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET ciphertext=excluded.ciphertext,media_type=excluded.media_type,size_bytes=excluded.size_bytes,sha256=excluded.sha256,content_revision=excluded.content_revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at', before.id, box.encrypt(parsed.base64), parsed.metadata.media_type, parsed.bytes.length, parsed.metadata.sha256, (previous?.content_revision ?? -1) + 1, previous?.created_by || actor.id, actor.id, previous?.created_at || time, time); audit?.(actor, 'Document content replaced', `Document ${before.id}; metadata revision ${before.revision} to ${before.revision + 1}; previous content SHA256 ${previous?.sha256 || 'none'}`, before.subscriber_id ? get('SELECT reseller_id FROM subscribers WHERE id=?', before.subscriber_id)?.reseller_id : null); return publicRow(get('SELECT * FROM reference_user_documents WHERE id=?', before.id)); });
  }
  function read(actor, subscriberId, documentId) {
    const row = documentRow(actor, subscriberId, documentId), stored = get('SELECT * FROM reference_document_content WHERE document_id=?', row.id); if (!stored) fail(404, 'This document has metadata only; no file content was uploaded');
    let base64, bytes; try { base64 = box.decrypt(stored.ciphertext); bytes = decode(base64); } catch { fail(503, 'Document content could not be verified; ask an administrator to review storage'); }
    if (bytes.length !== stored.size_bytes || createHash('sha256').update(bytes).digest('hex') !== stored.sha256) fail(503, 'Document content integrity check failed');
    try { sniff(bytes, stored.media_type); } catch { fail(503, 'Stored document type could not be verified'); }
    const metadata = JSON.parse(row.metadata_json); return { filename: downloadName(metadata.filename, stored.media_type, row.id), media_type: stored.media_type, base64, sha256: stored.sha256, size_bytes: stored.size_bytes, revision: row.revision, content_revision: stored.content_revision, download_only: true };
  }
  function restore(actor, subscriberId, documentId, body) {
    object(body, ['revision']);
    if (!Number.isSafeInteger(body.revision) || body.revision < 0) fail(428, 'Load the current archived document revision before restoring it');
    return tx(() => { const row = documentRow(actor, subscriberId, documentId, true); if (row.revision !== body.revision) fail(409, 'Document changed; reload before restoring it'); if (!row.deleted_at) fail(409, 'This document is already active'); if (get('SELECT COUNT(*) n FROM reference_user_documents WHERE subscriber_id=? AND deleted_at IS NULL', row.subscriber_id).n >= DOCUMENT_MAX) fail(429, 'This user has reached the 32 active document limit'); const changed = run('UPDATE reference_user_documents SET deleted_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND deleted_at IS NOT NULL', iso(), row.id, body.revision); if (Number(changed.changes) !== 1) fail(409, 'Document changed; reload before restoring it'); audit?.(actor, 'Document restored', `Document ${row.id}; retained content unchanged; metadata revision ${row.revision} to ${row.revision + 1}`, get('SELECT reseller_id FROM subscribers WHERE id=?', row.subscriber_id)?.reseller_id); return publicRow(get('SELECT * FROM reference_user_documents WHERE id=?', row.id)); });
  }
  function archivedQuery(query) { object(query, ['archived']); if (query.archived === undefined || query.archived === false || query.archived === 'false') return false; if (query.archived === true || query.archived === 'true') return true; fail(400, 'Archived must be true or false'); }
  function handle({ actor, method, path, body = {}, query = {} }) {
    if (typeof path !== 'string') return undefined;
    const match = path.match(/^\/users\/([A-Za-z0-9_-]+)\/documents(?:\/(upload)|\/([A-Za-z0-9_-]+)\/(content|restore))?$/); if (!match) return undefined;
    const verb = String(method).toUpperCase(), current = currentActor(actor, verb, path), subscriberId = match[1];
    if (match[2]) { object(query, []); if (verb !== 'POST') fail(405, 'Use POST to upload document content'); return { data: upload(current, subscriberId, body), status: 201 }; }
    if (match[4] === 'restore') { object(query, []); if (verb !== 'POST') fail(405, 'Use POST to restore a document'); return { data: restore(current, subscriberId, match[3], body) }; }
    if (match[3]) object(query, []);
    if (match[3]) { if (verb === 'GET') return { data: read(current, subscriberId, match[3]) }; if (verb === 'PATCH') return { data: replace(current, subscriberId, match[3], body) }; fail(405, 'Use GET or PATCH for document content'); }
    if (verb !== 'GET') return undefined;
    const archived = archivedQuery(query), sub = subscriber(current, subscriberId), rows = all('SELECT * FROM reference_user_documents WHERE subscriber_id=? AND deleted_at IS ' + (archived ? 'NOT ' : '') + 'NULL ORDER BY created_at,id', sub.id).map(publicRow); return { data: { items: rows, archived, content_storage_supported: true, limits, notice } };
  }
  return { handle, decorateMetadata, limits };
}

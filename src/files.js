// Ảnh đính kèm của công việc hỗ trợ: lưu ở data/uploads/<userId>/, đẩy lên easyhrm khi đồng bộ.
// Chính sách lưu trữ cho nhẹ máy:
//  - Nén khi lưu: cạnh dài tối đa 1920px; chọn bản nhỏ nhất giữa JPEG chất lượng 82 và PNG bảng màu (đủ đọc rõ chữ); GIF giữ nguyên.
//    Bản nén không nhỏ hơn đáng kể thì giữ bản gốc.
//  - Giữ 90 ngày (FILE_RETENTION_DAYS): quá hạn thì xoá khỏi máy (ảnh đã đẩy lên easyhrm vẫn còn trên easyhrm).
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { db, dataDir } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS task_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  stored TEXT NOT NULL,             -- tên file trên đĩa (ngẫu nhiên)
  synced INTEGER NOT NULL DEFAULT 0, -- 1 = đã đưa lên easyhrm
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_task_files_task ON task_files(task_id);
`);

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_TASK = 20;
const MAX_SIDE = 1920;
const JPEG_QUALITY = 82;
export const RETENTION_DAYS = Math.max(1, Number(process.env.FILE_RETENTION_DAYS) || 90);
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const dirOf = userId => join(dataDir, 'uploads', String(Number(userId)));

function safeName(name, ext, i) {
  const base = String(name || '').replace(/\.[a-z0-9]+$/i, '').normalize('NFC')
    .replace(/[^\p{L}\p{N} _.-]+/gu, '').trim().slice(0, 80);
  return `${base || `anh-${Date.now()}-${i + 1}`}.${ext}`;
}

/** Nén ảnh: trả về { buf, ext, mime } mới, hoặc null nếu giữ bản gốc. */
async function compress(buf, ext) {
  if (ext === 'gif') return null; // có thể là ảnh động
  try {
    const base = () => sharp(buf, { failOn: 'none' })
      .rotate() // xoay theo EXIF (ảnh chụp điện thoại)
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' }); // nền trong suốt → trắng
    // Ảnh chụp (JPEG/WebP) → chỉ JPEG (giữ màu thật). Ảnh PNG (thường là chụp màn hình, nhiều mảng màu phẳng)
    // → thử thêm PNG bảng màu, lấy bản nhỏ nhất.
    const candidates = [{ buf: await base().jpeg({ quality: JPEG_QUALITY, mozjpeg: true }).toBuffer(), ext: 'jpg', mime: 'image/jpeg' }];
    if (ext === 'png') {
      candidates.push({ buf: await base().png({ compressionLevel: 9, palette: true, quality: 90, effort: 8 }).toBuffer(), ext: 'png', mime: 'image/png' });
    }
    candidates.sort((a, b) => a.buf.length - b.buf.length);
    return candidates[0].buf.length < buf.length * 0.9 ? candidates[0] : null;
  } catch {
    return null; // ảnh lạ sharp không đọc được → giữ nguyên
  }
}

/**
 * Bước 1 (chưa ghi gì): kiểm tra + nén. files: [{ name, type, data (base64, có thể kèm tiền tố data:...;base64,) }]
 * Tách riêng để tạo việc mới chỉ sau khi ảnh đã nén xong (đồng bộ không chạy trước khi có ảnh).
 */
export async function prepareFiles(files, existing = 0) {
  if (!Array.isArray(files) || !files.length) return [];
  if (existing + files.length > MAX_FILES_PER_TASK) throw new Error(`Tối đa ${MAX_FILES_PER_TASK} ảnh mỗi công việc`);
  // Kiểm tra hết trước rồi mới ghi, để không lưu dở dang
  const prepared = files.map((f, i) => {
    const ext = TYPES[f?.type];
    if (!ext) throw new Error(`"${f?.name || 'file'}" không phải ảnh PNG/JPG/GIF/WEBP`);
    const buf = Buffer.from(String(f.data || '').replace(/^data:[^,]*,/, ''), 'base64');
    if (!buf.length) throw new Error(`Ảnh "${f.name || ''}" bị rỗng`);
    if (buf.length > MAX_FILE_BYTES) throw new Error(`Ảnh "${f.name || ''}" lớn hơn 10MB`);
    if (!looksLikeImage(buf, ext)) throw new Error(`"${f.name || 'file'}" không phải ảnh hợp lệ`);
    return { buf, ext, mime: f.type, name: f.name, i };
  });
  for (const p of prepared) {
    const c = await compress(p.buf, p.ext);
    if (c) Object.assign(p, c);
    p.name = safeName(p.name, p.ext, p.i);
  }
  return prepared;
}

/** Bước 2: ghi ảnh đã chuẩn bị vào đĩa + CSDL. Trả về id các ảnh. */
export function storeFiles(userId, taskId, prepared) {
  if (!prepared.length) return [];
  mkdirSync(dirOf(userId), { recursive: true });
  const ins = db.prepare('INSERT INTO task_files (user_id, task_id, name, mime, size, stored) VALUES (?,?,?,?,?,?)');
  return prepared.map(p => {
    const stored = `${randomBytes(12).toString('hex')}.${p.ext}`;
    writeFileSync(join(dirOf(userId), stored), p.buf);
    const r = ins.run(userId, taskId, p.name, p.mime, p.buf.length, stored);
    return Number(r.lastInsertRowid);
  });
}

/** Thêm ảnh vào việc đã có. */
export async function saveFiles(userId, taskId, files) {
  const existing = db.prepare('SELECT COUNT(*) n FROM task_files WHERE task_id = ?').get(taskId).n;
  return storeFiles(userId, taskId, await prepareFiles(files, existing));
}

// Kiểm tra chữ ký file (magic bytes) để không nhận file giả đuôi ảnh
function looksLikeImage(b, ext) {
  if (ext === 'png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (ext === 'jpg') return b[0] === 0xff && b[1] === 0xd8;
  if (ext === 'gif') return b.subarray(0, 3).toString('ascii') === 'GIF';
  if (ext === 'webp') return b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

export function listFiles(userId, taskId) {
  return db.prepare('SELECT id, name, mime, size, synced, created_at FROM task_files WHERE user_id = ? AND task_id = ? ORDER BY id').all(userId, taskId);
}

export function getFile(userId, taskId, fileId) {
  const f = db.prepare('SELECT * FROM task_files WHERE id = ? AND task_id = ? AND user_id = ?').get(fileId, taskId, userId);
  return f ? { ...f, path: join(dirOf(userId), f.stored) } : null;
}

/** Chỉ xoá được ảnh chưa đưa lên easyhrm. */
export function deleteFile(userId, taskId, fileId) {
  const f = getFile(userId, taskId, fileId);
  if (!f) return 'notfound';
  if (f.synced) return 'synced';
  rmSync(f.path, { force: true });
  db.prepare('DELETE FROM task_files WHERE id = ?').run(fileId);
  return 'ok';
}

export function deleteTaskFiles(userId, taskId) {
  for (const f of db.prepare('SELECT stored FROM task_files WHERE user_id = ? AND task_id = ?').all(userId, taskId)) {
    rmSync(join(dirOf(userId), f.stored), { force: true });
  }
  db.prepare('DELETE FROM task_files WHERE user_id = ? AND task_id = ?').run(userId, taskId);
}

/** Ảnh chưa đồng bộ, kèm nội dung để Playwright đưa vào ô file của easyhrm. */
export function unsyncedFiles(userId, taskId) {
  return db.prepare('SELECT * FROM task_files WHERE user_id = ? AND task_id = ? AND synced = 0 ORDER BY id').all(userId, taskId)
    .map(f => ({ id: f.id, name: f.name, mimeType: f.mime, buffer: readFileSync(join(dirOf(userId), f.stored)) }));
}

export function markFilesSynced(ids) {
  if (!ids.length) return;
  db.prepare(`UPDATE task_files SET synced = 1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
}

/** Xoá ảnh lưu quá RETENTION_DAYS ngày (cả file trên đĩa lẫn bản ghi). Trả về số ảnh đã xoá. */
export function purgeOldFiles(days = RETENTION_DAYS) {
  const old = db.prepare("SELECT id, user_id, stored FROM task_files WHERE created_at < datetime('now','localtime', ?)").all(`-${Number(days)} days`);
  for (const f of old) rmSync(join(dirOf(f.user_id), f.stored), { force: true });
  if (old.length) db.prepare(`DELETE FROM task_files WHERE id IN (${old.map(() => '?').join(',')})`).run(...old.map(f => f.id));
  return old.length;
}

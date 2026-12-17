// Bot Zalo nhận tin trong nhóm nội bộ: kinh doanh nhắn "@BOT <nội dung>" → tạo yêu cầu hỗ trợ cho người nhận việc.
// Zalo Bot Platform gọi POST /webhook/zalo (header X-Bot-Api-Secret-Token). Tài liệu: https://bot.zaloplatforms.com/docs
// Cấu hình (.env): ZALO_BOT_TOKEN, ZALO_WEBHOOK_SECRET, ZALO_GROUP_IDS, ZALO_TICKET_USER, ZALO_BOT_NAMES, ZALO_PROJECT (tuỳ chọn).
import { createHash, timingSafeEqual } from 'node:crypto';
import { db, listUsers, createTask, deleteTask } from './db.js';
import * as files from './files.js';
import { aiEnabled, extractTicket } from './ai.js';
import { enqueue, syncHooks } from './sync.js';

const API = 'https://bot-api.zaloplatforms.com';
const TOKEN = () => String(process.env.ZALO_BOT_TOKEN || '').trim();
const SECRET = () => String(process.env.ZALO_WEBHOOK_SECRET || '').trim();
const csv = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
export const enabled = () => !!(TOKEN() && SECRET());

db.exec(`CREATE TABLE IF NOT EXISTS zalo_seen (
  message_id TEXT PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`); // Zalo có thể gửi lại cùng một tin → không tạo trùng yêu cầu

db.exec(`CREATE TABLE IF NOT EXISTS zalo_pending (
  task_id INTEGER PRIMARY KEY,
  chat_id TEXT NOT NULL,
  sender TEXT,
  error_sent INTEGER NOT NULL DEFAULT 0
)`); // việc đang chờ tạo thẻ trên easyhrm → biết trả lời vào nhóm nào khi xong
const EASYHRM_URL = () => `${(process.env.EASYHRM_URL || 'https://hotro.easyhrm.vn').replace(/\/$/, '')}/helpdesk-kanban`;

const MAX_PER_MIN = 10;                // chống spam trong nhóm
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const created = [];                    // thời điểm các yêu cầu đã tạo (60 giây gần nhất)
const unknownGroups = new Set();       // nhóm lạ đã ghi log (mỗi nhóm 1 lần)

// ---------- Gọi API Zalo (token nằm trong đường dẫn → không bao giờ ghi URL ra log) ----------
export async function callApi(method, body = {}) {
  const res = await fetch(`${API}/bot${TOKEN()}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Zalo ${method}: ${j.description || `HTTP ${res.status}`}`);
  return j.result;
}
const reply = (chatId, text) => callApi('sendMessage', { chat_id: chatId, text: String(text).slice(0, 2000) })
  .catch(e => console.warn('[zalo] không gửi được tin trả lời:', e.message));

// ---------- Phân tích tin ----------
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let botName = null; // tên tài khoản bot (getMe), dùng khi chưa đặt ZALO_BOT_NAMES
async function mentionRegex() {
  let names = csv(process.env.ZALO_BOT_NAMES);
  if (!names.length) {
    botName ??= await callApi('getMe').then(r => r.account_name || '').catch(() => '');
    names = botName ? [botName] : [];
  }
  if (!names.length) return null;
  // dài trước để "@Helpdesk Bot" không bị cắt thành "@Helpdesk"
  return new RegExp(`@(?:${names.sort((a, b) => b.length - a.length).map(n => esc(n).replace(/\s+/g, '\\s+')).join('|')})`, 'giu');
}

/** Lấy nội dung yêu cầu từ sự kiện. Trả về null nếu tin không dành cho bot. */
export async function parseEvent(evt) {
  const m = evt?.message;
  if (!m || m.chat?.chat_type !== 'GROUP' || m.from?.is_bot) return null;
  const isImage = evt.event_name === 'message.image.received';
  if (evt.event_name !== 'message.text.received' && !isImage) return null;
  const raw = String((isImage ? m.caption : m.text) || '');
  const re = await mentionRegex();
  if (!re || !re.test(raw)) return null; // chỉ xử lý tin có @BOT
  re.lastIndex = 0;
  return {
    messageId: String(m.message_id || ''),
    chatId: String(m.chat.id),
    sender: String(m.from?.display_name || 'Không rõ').slice(0, 100),
    at: Number(m.date) || Date.now(),
    text: raw.replace(re, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(),
    photoUrl: isImage && /^https:\/\//.test(m.photo_url || '') ? m.photo_url : null,
  };
}

const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
function sniff(buf) {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.subarray(0, 4).toString() === 'GIF8') return 'image/gif';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}
async function downloadImage(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get('content-length')) > MAX_IMAGE_BYTES) throw new Error('ảnh lớn hơn 10MB');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('ảnh lớn hơn 10MB');
  const type = sniff(buf);
  if (!type) throw new Error('không phải ảnh PNG/JPG/GIF/WEBP');
  return { type, name: `zalo.${TYPES[type]}`, data: `data:${type};base64,${buf.toString('base64')}` };
}

const fmtTime = ms => new Date(ms).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });

/** Từ tin nhắn → các trường của yêu cầu (AI nếu có, không thì lấy câu đầu). */
export async function buildTicket(p, image, ownerId) {
  let ai = null;
  if (aiEnabled() && (p.text || image)) {
    ai = await extractTicket({ text: p.text, images: image ? [image.data] : [], userId: ownerId })
      .catch(e => { console.warn('[zalo] AI không đọc được, tạo theo quy tắc:', e.message); return null; });
  }
  const firstLine = p.text.split('\n').map(s => s.trim()).find(Boolean) || 'Yêu cầu từ ảnh chụp';
  const lines = [`Nguồn: nhóm Zalo nội bộ — ${p.sender} (${fmtTime(p.at)})`];
  if (ai?.mst) lines.push(`MST: ${ai.mst}`);
  if (ai?.contact) lines.push(`Liên hệ: ${ai.contact}`);
  if (ai?.summary) lines.push(`Tóm tắt: ${ai.summary}`);
  lines.push('', p.text || '(chỉ có ảnh đính kèm)');
  if (ai?.transcript) lines.push('', 'Nội dung đọc từ ảnh (AI, có thể sai vài chữ):', ai.transcript);
  return {
    title: ai?.title || firstLine.slice(0, 100),
    customer: ai?.customer || null,
    priority: ai?.priority || 'normal',
    description: lines.join('\n'),
    project: String(process.env.ZALO_PROJECT || '').trim() || undefined,
    ai: !!ai,
  };
}

// ---------- Xử lý 1 sự kiện (xếp hàng nối tiếp để AI không bị giới hạn "1 lượt đang chạy / người") ----------
async function handle(evt) {
  const p = await parseEvent(evt);
  // Ghi vết để biết Zalo có gửi tin về không và vì sao bị bỏ qua (nội dung chỉ ghi khi ZALO_DEBUG=1)
  const m = evt?.message;
  console.log(`[zalo] sự kiện ${evt?.event_name} · ${m?.chat?.chat_type || '?'} ${m?.chat?.id || ''} · ${p ? 'có @BOT' : 'bỏ qua (không @BOT / sai loại tin)'}`
    + (process.env.ZALO_DEBUG === '1' ? ` · văn bản: ${JSON.stringify(String(m?.text || m?.caption || '').slice(0, 200))}` : ''));
  if (!p) return;
  const groups = csv(process.env.ZALO_GROUP_IDS);
  if (!groups.includes(p.chatId)) {
    if (!unknownGroups.has(p.chatId)) {
      unknownGroups.add(p.chatId);
      console.log(`[zalo] có người @BOT trong nhóm chưa được phép (mã nhóm: ${p.chatId}). Muốn nhận tin nhóm này: thêm mã vào ZALO_GROUP_IDS trong .env rồi khởi động lại.`);
    }
    return;
  }
  const owner = listUsers().find(u => u.username.toLowerCase() === String(process.env.ZALO_TICKET_USER || '').trim().toLowerCase());
  if (!owner) return console.error('[zalo] ZALO_TICKET_USER không trùng tài khoản nào đã đăng nhập app — chưa tạo được yêu cầu');
  if (p.messageId && !db.prepare('INSERT OR IGNORE INTO zalo_seen (message_id) VALUES (?)').run(p.messageId).changes) return; // tin đã xử lý
  db.prepare("DELETE FROM zalo_seen WHERE at < datetime('now','localtime','-3 days')").run();
  if (!p.text && !p.photoUrl) return reply(p.chatId, 'Bạn nhắn kèm nội dung yêu cầu sau @BOT nhé (khách hàng, vấn đề cần hỗ trợ).');
  const now = Date.now();
  while (created.length && now - created[0] > 60_000) created.shift();
  if (created.length >= MAX_PER_MIN) return reply(p.chatId, `⚠ Bot nhận quá nhiều yêu cầu trong 1 phút (tối đa ${MAX_PER_MIN}). Đợi một chút rồi nhắn lại.`);

  let image = null, imageErr = null;
  if (p.photoUrl) image = await downloadImage(p.photoUrl).catch(e => { imageErr = e.message; return null; }); // tải ngay, link ảnh có thể hết hạn
  let prepared = [];
  try {
    if (image) prepared = await files.prepareFiles([image]);
    const t = await buildTicket(p, image, owner.id);
    const task = createTask(owner.id, { ...t, customer: t.customer || 'Chưa rõ khách hàng' });
    try { files.storeFiles(owner.id, task.id, prepared); } catch (e) { deleteTask(owner.id, task.id); throw e; }
    // origin 'zalo' = thẻ tạo trên easyhrm với người phụ trách TRỐNG (ai nhận thì vào easyhrm tự nhận)
    db.prepare("UPDATE tasks SET origin = 'zalo' WHERE id = ?").run(task.id);
    db.prepare('INSERT OR REPLACE INTO zalo_pending (task_id, chat_id, sender) VALUES (?,?,?)').run(task.id, p.chatId, p.sender);
    created.push(Date.now());
    enqueue();
    console.log(`[zalo] nhận yêu cầu #${task.id} từ ${p.sender}: ${task.title}`);
    reply(p.chatId, [
      `⏳ Đã nhận yêu cầu: ${task.title}`,
      `Khách hàng: ${t.customer || 'chưa nhận ra — bạn bổ sung giúp'}. Đang tạo thẻ trên easyhrm…`,
      imageErr ? `⚠ Không tải được ảnh (${imageErr}), bạn gửi lại ảnh trực tiếp trên thẻ giúp.` : '',
    ].filter(Boolean).join('\n'));
  } catch (e) {
    console.error('[zalo] lỗi tạo yêu cầu:', e.message);
    reply(p.chatId, '⚠ Bot chưa tạo được yêu cầu này. Bạn báo trực tiếp cho người nhận xử lý giúp.');
  }
}

/** Thẻ đã tạo xong trên easyhrm: báo vào nhóm, rồi xoá bản ghi trong app (yêu cầu chưa có người nhận, không phải việc của ai) */
async function onPushed(task, ref) {
  const pend = db.prepare('SELECT * FROM zalo_pending WHERE task_id = ?').get(task.id);
  const fresh = db.prepare('SELECT title, remote_title, user_id FROM tasks WHERE id = ?').get(task.id) || task; // bản mới có tiêu đề thật trên easyhrm
  // Xoá nội dung khỏi app: còn lưu trên easyhrm. Không ghi ignored_refs — ai nhận thẻ thì thẻ tự về app của người đó ở lượt đọc ngược kế tiếp
  files.deleteTaskFiles(fresh.user_id, task.id);
  for (const t of ['task_notes', 'late_reasons']) db.prepare(`DELETE FROM ${t} WHERE task_id = ?`).run(task.id);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
  db.prepare('DELETE FROM zalo_pending WHERE task_id = ?').run(task.id);
  console.log(`[zalo] đã tạo thẻ ${ref} (chưa có người phụ trách)`);
  if (pend) {
    await reply(pend.chat_id, `📌 Đã tạo thẻ ${ref}: ${fresh.remote_title || fresh.title}\nChưa có người phụ trách — ai nhận xử lý vào ${EASYHRM_URL()} để nhận nhé.`);
  }
}
/** Tạo thẻ lỗi: báo vào nhóm 1 lần (app tự thử lại, việc vẫn nằm trong danh sách của người nhận để theo dõi) */
async function onPushFailed(task) {
  const pend = db.prepare('SELECT * FROM zalo_pending WHERE task_id = ?').get(task.id);
  if (!pend || pend.error_sent) return;
  db.prepare('UPDATE zalo_pending SET error_sent = 1 WHERE task_id = ?').run(task.id);
  await reply(pend.chat_id, '⚠ Chưa tạo được thẻ trên easyhrm cho yêu cầu vừa rồi. Hệ thống sẽ tự thử lại; nếu gấp, bạn tạo thẻ trực tiếp trên easyhrm.');
}
syncHooks.pushed = onPushed;
syncHooks.pushFailed = onPushFailed;

let chain = Promise.resolve();

/** Express handler cho POST /webhook/zalo */
export function webhook(req, res) {
  if (!enabled()) return res.status(404).end();
  // So sánh băm để không lộ độ dài / không dò được từng ký tự
  const sent = createHash('sha256').update(String(req.headers['x-bot-api-secret-token'] || '')).digest();
  if (!timingSafeEqual(sent, createHash('sha256').update(SECRET()).digest())) return res.status(403).json({ error: 'forbidden' });
  res.json({ message: 'Success' }); // trả lời ngay, xử lý nền
  chain = chain.then(() => handle(req.body)).catch(e => console.error('[zalo]', e.message));
}

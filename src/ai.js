// Đọc tin nhắn / ảnh chụp đoạn chat với khách → điền sẵn form "Yêu cầu hỗ trợ".
// Dùng AI Gateway nội bộ của SoftDreams (chuẩn OpenAI): model SDS-AI/softdream chạy trên máy chủ công ty,
// dữ liệu khách hàng không ra ngoài. Cần mạng công ty/VPN tới 10.100.110.251.
// Cấu hình (.env): SDS_AI_KEY (bắt buộc), SDS_AI_URL, SDS_AI_MODEL.

const baseUrl = () => (process.env.SDS_AI_URL || 'http://10.100.110.251:30301/v1').replace(/\/$/, '');
const model = () => process.env.SDS_AI_MODEL || 'SDS-AI/softdream';
export const aiEnabled = () => !!process.env.SDS_AI_KEY;

const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const SYSTEM = `Bạn là trợ lý của đội hỗ trợ phần mềm SoftDreams (EasyInvoice, EasyCA, EasyBooks, EasyPOS, phần mềm bệnh viện…).
Từ tin nhắn hoặc ảnh chụp đoạn chat của khách hàng, trích xuất 1 yêu cầu hỗ trợ. Chỉ trả về đúng 1 đối tượng JSON, không giải thích:
{
  "title": "việc cần xử lý, ngắn gọn (≤ 12 từ), bắt đầu bằng động từ hoặc tên lỗi, KHÔNG chứa tên khách hàng, không lời chào",
  "customer": "tên đơn vị khách hàng (công ty / bệnh viện / phòng khám…) đúng như trong tin, hoặc null",
  "mst": "mã số thuế nếu có (10 hoặc 10-3 chữ số), hoặc null",
  "contact": "người liên hệ + số điện thoại nếu có, hoặc null",
  "priority": "urgent CHỈ khi khách nói rõ gấp / khẩn / cần ngay, hoặc cả hệ thống ngừng hoạt động; high nếu lỗi chặn một nghiệp vụ (không xuất / ký / in được…) hoặc khách cần trong hôm nay; low nếu chỉ hỏi thông tin / hướng dẫn; còn lại normal",
  "summary": "tóm tắt vấn đề 1–3 câu",
  "transcript": "toàn bộ nội dung tin nhắn đọc được trong ảnh, giữ nguyên chữ, mỗi tin 1 dòng (null nếu đầu vào là chữ)"
}`;

const str = (v, max) => (typeof v === 'string' && v.trim() && !/^(null|none|không có)$/i.test(v.trim()) ? v.trim().slice(0, max) : null);

/** Lấy đối tượng JSON đầu tiên trong câu trả lời (model có thể bọc ```json … ```). */
function parseJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('SDS-AI trả về không đúng định dạng — thử lại');
  try { return JSON.parse(s.slice(start, end + 1)); } catch { throw new Error('SDS-AI trả về không đúng định dạng — thử lại'); }
}

/**
 * text: nội dung tin nhắn (có thể rỗng); images: ['data:image/...;base64,...'] (tối đa 3).
 * Trả về { title, customer, mst, contact, priority, summary, transcript, model, ms }.
 */
export async function extractTicket({ text = '', images = [] }) {
  if (!aiEnabled()) throw new Error('Chưa cấu hình SDS_AI_KEY trong .env');
  const content = images.length
    ? [{ type: 'text', text: text ? `Tin nhắn kèm theo:\n${text}\n\nĐọc thêm ảnh chụp đoạn chat bên dưới.` : 'Đọc ảnh chụp đoạn chat với khách hàng.' },
      ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
    : text;
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(`${baseUrl()}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SDS_AI_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model(), temperature: 0, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content }] }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? 'SDS-AI phản hồi quá lâu — thử lại' : 'Không kết nối được SDS-AI (máy chạy app cần mạng công ty / VPN)');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = JSON.stringify(body.error || body).toLowerCase();
    if (res.status === 401 || /virtual key/.test(msg)) throw new Error('API Key SDS-AI không hợp lệ hoặc đã bị thu hồi — liên hệ RnD');
    if (res.status === 429 || /limit/.test(msg)) throw new Error('SDS-AI đang vượt giới hạn — chờ một lúc rồi thử lại');
    if (res.status === 403 || /not allowed|permission/.test(msg)) throw new Error(`Key chưa được dùng model ${model()} — liên hệ RnD`);
    throw new Error(`SDS-AI lỗi (HTTP ${res.status}) — thử lại sau`);
  }
  const j = parseJson(body.choices?.[0]?.message?.content);
  const mst = str(j.mst, 20)?.replace(/[^\d-]/g, '');
  return {
    title: str(j.title, 200),
    customer: str(j.customer, 200),
    mst: mst && /^\d{10}(-\d{3})?$/.test(mst) ? mst : null,
    contact: str(j.contact, 200),
    priority: PRIORITIES.includes(j.priority) ? j.priority : 'normal',
    summary: str(j.summary, 1500),
    transcript: images.length ? str(j.transcript, 8000) : null,
    model: model(),
    ms: Date.now() - t0,
  };
}

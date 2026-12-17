// Cài bot Zalo cho nhóm nội bộ.
//   npm run zalo                 # kiểm tra token (getMe) và cho biết bot có vào được nhóm không
//   npm run zalo -- --set        # đăng ký webhook về link public của app (Tailscale/Cloudflare)
//   npm run zalo -- --set https://ten-may.ts.net   # hoặc chỉ định địa chỉ gốc
//   npm run zalo -- --off        # gỡ webhook
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { callApi } from '../src/zalo.js';
import { dataDir } from '../src/db.js';

const [, , flag, base] = process.argv;
const fail = m => { console.error('✗ ' + m); process.exit(1); };
if (!process.env.ZALO_BOT_TOKEN) fail('Chưa có ZALO_BOT_TOKEN trong .env');

const me = await callApi('getMe').catch(e => fail(e.message));
console.log(`✓ Token hợp lệ: bot "${me.account_name}" (id ${me.id}, loại ${me.account_type})`);
console.log(me.can_join_groups
  ? '✓ Bot có thể tham gia nhóm.'
  : '✗ can_join_groups = false: bot này hiện KHÔNG thêm được vào nhóm. Kiểm tra lại cài đặt bot trên bot.zaloplatforms.com.');

if (flag === '--off') {
  await callApi('deleteWebhook').catch(e => fail(e.message));
  console.log('✓ Đã gỡ webhook.');
} else if (flag === '--set') {
  const secret = process.env.ZALO_WEBHOOK_SECRET || '';
  if (secret.length < 8 || secret.length > 256) fail('ZALO_WEBHOOK_SECRET phải dài 8–256 ký tự (đặt một chuỗi ngẫu nhiên trong .env)');
  let root = base;
  if (!root) {
    try { root = JSON.parse(readFileSync(join(dataDir, 'tailscale-url.json'), 'utf8').replace(/^﻿/, '')).url; } catch { /* chưa có */ }
  }
  if (!/^https:\/\//.test(root || '')) fail('Không tìm thấy link HTTPS public của app — truyền vào: npm run zalo -- --set https://...');
  const url = root.replace(/\/$/, '') + '/webhook/zalo';
  const r = await callApi('setWebhook', { url, secret_token: secret }).catch(e => fail(e.message));
  console.log(`✓ Đã đăng ký webhook: ${r.url}`);
  const v = r.verification;
  console.log(v?.ok ? '✓ Zalo gọi thử webhook thành công.' : `✗ Zalo gọi thử webhook chưa được (${v?.outcome || 'không rõ'}): ${v?.hint || ''} — app đã chạy và mở được từ internet chưa?`);
} else {
  console.log('Dùng --set để đăng ký webhook, --off để gỡ.');
}

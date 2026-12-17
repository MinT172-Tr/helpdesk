// Hàng đợi đồng bộ: chạy tuần tự, mỗi người dùng 1 phiên trình duyệt riêng.
import * as db from './db.js';
import notifier from 'node-notifier';
import { launch, openUserPage, gotoKanban, readProjects, pushTask, scanHelpdesk, lookupCards } from './easyhrm.js';
import { decrypt } from './secret.js';
import { unsyncedFiles, markFilesSynced } from './files.js';
import { canWrite } from './uihealth.js';
import { hasPush, sendToUser } from './push.js';

export const PAUSED_MSG = 'Tạm dừng đồng bộ: giao diện easyhrm vừa thay đổi — việc vẫn lưu trong app, sẽ tự đồng bộ khi ổn';
/** server.js gán: chạy kiểm tra giao diện easyhrm khi đồng bộ gặp lỗi (có giãn cách). */
export const syncHooks = { suspect: () => {}, pushed: () => {}, pushFailed: () => {} };

let running = false;
let again = false;
const projectRefresh = new Set(); // userId cần lấy lại danh sách dự án
export const syncState = { running: false, lastRun: null, errors: {}, lastPull: {} }; // errors/lastPull: theo userId

export function enqueue() {
  if (running) { again = true; return; }
  run().catch(e => console.error('[sync]', e));
}

export function refreshProjects(userId) {
  projectRefresh.add(userId);
  enqueue();
}

const pullQueue = new Set(); // userId cần đọc ngược kanban hỗ trợ
export function pullHelpdesk(userId) {
  pullQueue.add(userId);
  enqueue();
}

// Việc đang mở mà lượt quét không thấy thẻ → tìm riêng từng thẻ theo tiêu đề (tối đa LOOKUP_MAX thẻ/lượt,
// xoay vòng: thẻ lâu chưa được tìm nhất đi trước), để thẻ đã Hoàn thành từ lâu không bị kẹt ở "đang làm".
const LOOKUP_MAX = 15;
const lookedAt = new Map(); // task id → lần tìm gần nhất
const missCount = new Map(); // task id → số lần tìm riêng liên tiếp không thấy
const GONE_AFTER = 2;
async function findMissing(page, userId, cards) {
  const seen = new Set(cards.map(c => c.code));
  const missing = db.openLinkedTasks(userId).filter(t => !seen.has(t.remote_ref))
    .sort((a, b) => (lookedAt.get(a.id) || 0) - (lookedAt.get(b.id) || 0))
    .slice(0, LOOKUP_MAX);
  for (const t of missing) lookedAt.set(t.id, Date.now());
  const found = await lookupCards(page, missing.map(t => ({ code: t.remote_ref, title: t.remote_title || t.title, project: t.project })));
  // Thẻ đã bị xoá trên easyhrm: tìm riêng nhiều lượt liên tiếp vẫn không thấy (thẻ còn trong 80 ngày gần đây,
  // nằm trong khoảng ngày đã nới) → gỡ khỏi app để không báo "chưa hoàn thành" mãi.
  const got = new Set(found.map(c => c.code));
  for (const t of missing) {
    if (got.has(t.remote_ref)) { missCount.delete(t.id); continue; }
    const n = (missCount.get(t.id) || 0) + 1;
    missCount.set(t.id, n);
    const ageDays = (Date.now() - new Date(String(t.created_at).replace(' ', 'T')).getTime()) / 86_400_000;
    if (n >= GONE_AFTER && ageDays <= 80) {
      db.deleteTask(userId, t.id);
      missCount.delete(t.id);
      console.log(`[sync] thẻ ${t.remote_ref} không còn trên easyhrm (đã xoá?) → gỡ khỏi app`);
    }
  }
  return found;
}

async function pullUser(page, user, auth) {
  try {
    const cards = await scanHelpdesk(page, auth);
    cards.push(...await findMissing(page, user.id, cards).catch(e => { console.warn('[sync] tìm thẻ thiếu:', e.message); return []; }));
    const r = db.applyRemoteCards(user.id, cards, user.display_name);
    syncState.lastPull[user.id] = { at: new Date().toISOString(), scanned: cards.length, updated: r.updated.length, imported: r.imported.length };
    // Đã bật thông báo đẩy → gửi tới mọi thiết bị của người đó; chưa bật → thông báo Windows nếu đang dùng app trên máy chạy server
    if (r.imported.length && hasPush(user.id)) {
      sendToUser(user.id, {
        title: `${r.imported.length} yêu cầu mới giao cho bạn trên easyhrm`,
        body: r.imported.slice(0, 3).map(c => `• ${c.code} ${c.title}`).join('\n'),
        tag: `new-${Date.now()}`, url: '/', urgent: true,
      }).catch(() => {});
    } else if (r.imported.length && db.desktopUser()?.id === user.id) {
      notifier.notify({
        title: `${r.imported.length} yêu cầu mới giao cho bạn trên easyhrm`,
        message: r.imported.slice(0, 3).map(c => `• ${c.code} ${c.title}`).join('\n'),
        appID: 'Helpdesk Notes', sound: true, wait: false,
      });
    }
  } catch (e) {
    db.setPullError(user.id, String(e.message || e).split('\n')[0].slice(0, 300));
    syncHooks.suspect(e);
  }
}

export const authOf = user => ({
  userId: user.id,
  username: user.username,
  getPassword: () => (user.password_enc ? decrypt(user.password_enc) : null),
});

async function syncUser(browser, userId, ids) {
  const user = db.getUser(userId);
  if (!user) return;
  const auth = authOf(user);
  const page = await openUserPage(browser, userId);
  delete syncState.errors[userId];
  try {
    await gotoKanban(page, auth);
    db.setUserProjects(userId, await readProjects(page));
    projectRefresh.delete(userId);
    for (const id of ids) {
      const task = db.getTask(userId, id);
      if (!task) continue;
      db.setSync(id, { sync_status: 'syncing', sync_error: null });
      try {
        task.files = unsyncedFiles(userId, id);
        task.reasons = db.unsyncedReasons(id);
        const r = await pushTask(page, task, auth, {
          onCreated: (title, fileIds = []) => { db.setSync(id, { remote_created: 1, remote_title: title }); markFilesSynced(fileIds); },
          onFilesSynced: ids => markFilesSynced(ids),
          onReasonsSynced: ids => db.markReasonsSynced(ids),
          onRef: ref => db.setSync(id, { remote_ref: ref }),
        });
        const fields = { sync_status: 'synced', sync_error: null, remote_ref: r.ref, synced_at: new Date().toLocaleString('sv-SE') };
        if (r.remoteTitle) fields.remote_title = r.remoteTitle;
        if (r.pull.title) fields.title = r.pull.title;
        if (r.pull.priority) fields.priority = r.pull.priority;
        // Nếu người dùng sửa việc trong lúc đang đồng bộ thì giữ 'pending' để chạy lại
        if (db.getTask(userId, id)?.sync_status !== 'syncing') delete fields.sync_status;
        db.setSync(id, fields);
        db.markNotesSynced(id);
        if (task.origin === 'zalo' && r.ref) Promise.resolve(syncHooks.pushed(task, r.ref)).catch(e => console.warn('[zalo]', e.message));
      } catch (e) {
        const msg = String(e.message || e).split('\n')[0].slice(0, 300);
        db.setSync(id, { sync_status: 'error', sync_error: msg });
        if (task.origin === 'zalo') Promise.resolve(syncHooks.pushFailed(task)).catch(() => {});
        syncState.errors[userId] = msg;
        syncHooks.suspect(e);
      }
    }
    // Đọc ngược sau khi đã đẩy xong thay đổi của app (để không ghi đè việc người dùng vừa sửa)
    if (pullQueue.has(userId)) {
      pullQueue.delete(userId);
      await pullUser(page, db.getUser(userId), auth);
    }
  } catch (e) {
    const msg = String(e.message || e).split('\n')[0].slice(0, 300);
    syncState.errors[userId] = msg;
    for (const id of ids) db.setSync(id, { sync_status: 'error', sync_error: msg });
    syncHooks.suspect(e);
  } finally {
    await page.context().close().catch(() => {});
  }
}

async function run() {
  running = syncState.running = true;
  let browser;
  try {
    do {
      again = false;
      const byUser = db.pendingSyncByUser();
      for (const uid of [...projectRefresh, ...pullQueue]) if (!byUser.has(uid)) byUser.set(uid, []);
      // Giao diện easyhrm vừa đổi → không đọc/ghi (tránh ghi sai); việc giữ trạng thái chờ, tự chạy lại khi kiểm tra đạt
      if (byUser.size && !canWrite('helpdesk')) {
        for (const [uid, ids] of byUser) {
          for (const id of ids) db.setSync(id, { sync_status: 'pending', sync_error: PAUSED_MSG });
          syncState.errors[uid] = PAUSED_MSG;
        }
        projectRefresh.clear();
        pullQueue.clear();
        syncHooks.suspect();
        break;
      }
      if (!byUser.size) break;
      browser ??= await launch();
      for (const [userId, ids] of byUser) await syncUser(browser, userId, ids);
    } while (again);
  } catch (e) {
    console.error('[sync]', e.message);
  } finally {
    await browser?.close().catch(() => {});
    running = syncState.running = false;
    syncState.lastRun = new Date().toISOString();
  }
}

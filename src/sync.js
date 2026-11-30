// Hàng đợi đồng bộ: chạy tuần tự, mỗi người dùng 1 phiên trình duyệt riêng.
import * as db from './db.js';
import { launch, openUserPage, gotoKanban, readProjects, pushTask } from './easyhrm.js';
import { decrypt } from './secret.js';

let running = false;
let again = false;
const projectRefresh = new Set(); // userId cần lấy lại danh sách dự án
export const syncState = { running: false, lastRun: null, errors: {} }; // errors: userId → message

export function enqueue() {
  if (running) { again = true; return; }
  run().catch(e => console.error('[sync]', e));
}

export function refreshProjects(userId) {
  projectRefresh.add(userId);
  enqueue();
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
        const r = await pushTask(page, task, auth, {
          onCreated: () => db.setSync(id, { remote_created: 1, remote_title: task.title }),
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
      } catch (e) {
        const msg = String(e.message || e).split('\n')[0].slice(0, 300);
        db.setSync(id, { sync_status: 'error', sync_error: msg });
        syncState.errors[userId] = msg;
      }
    }
  } catch (e) {
    const msg = String(e.message || e).split('\n')[0].slice(0, 300);
    syncState.errors[userId] = msg;
    for (const id of ids) db.setSync(id, { sync_status: 'error', sync_error: msg });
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
      for (const uid of projectRefresh) if (!byUser.has(uid)) byUser.set(uid, []);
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

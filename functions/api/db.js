/**
 * 生产管理系统 - 云端数据同步 API (Cloudflare Pages Functions)
 *
 * 接口规范：
 *   GET  /api/db                  → 拉取云端最新数据 { version, updatedAt, db }
 *   GET  /api/db?history=1        → 列出每日快照 { snapshots:[{date,version,updatedAt,savedBy,counts}] }
 *   GET  /api/db?hist=YYYY-MM-DD  → 读取某一天的快照完整数据 { date, version, db }
 *   PUT  /api/db                  → 推送本地数据到云端（带 If-Version 头做乐观锁）
 *   OPTIONS /api/db               → CORS 预检
 *
 * KV 存储：
 *   key: "production_data"         → { version, updatedAt, db, savedBy }
 *   key: "snapshot:YYYY-MM-DD"     → { version, updatedAt, db, savedBy, date, savedAt }
 *        （每天第一次写入前，先把"当日开工前"的数据存一份；即昨日收工时的状态，保留最近 30 天）
 *
 * 防丢失保护：
 *   1) 每日快照：即使某天被旧数据覆盖，也能按日期回滚到当天开工前的状态。
 *   2) 骤减保护：本次提交的三车间记录总数若不足云端的 50%，直接拒绝写入（除非带 X-Force-Save: 1）。
 */

const KV_KEY = 'production_data';
const SNAP_PREFIX = 'snapshot:';
const SNAP_KEEP_DAYS = 30;
const SHRINK_GUARD_RATIO = 0.5;
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, If-Version, X-Force-Save',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

// 从 KV 读取当前数据
async function readData(kv) {
  try {
    const raw = await kv.get(KV_KEY, 'json');
    if (raw && typeof raw === 'object') {
      return {
        version: typeof raw.version === 'number' ? raw.version : 0,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
        db: raw.db || null,
        savedBy: raw.savedBy || '',
      };
    }
  } catch (e) {
    console.error('KV read error:', e);
  }
  return { version: 0, updatedAt: 0, db: null, savedBy: '' };
}

// 写入数据到 KV
async function writeData(kv, data) {
  await kv.put(KV_KEY, JSON.stringify(data));
}

function countsOf(db) {
  const n = (k) => (db && Array.isArray(db[k]) ? db[k].length : 0);
  return {
    assembly: n('assembly'),
    injection: n('injection'),
    silicone: n('silicone'),
    users: n('users'),
    products: n('products'),
    logs: n('logs'),
  };
}

function totalRecords(c) {
  return (c.assembly || 0) + (c.injection || 0) + (c.silicone || 0);
}

// 云端当前所在日期（北京时间 YYYY-MM-DD）
function todayKey(date) {
  const t = new Date(date.getTime() + 8 * 3600 * 1000);
  return t.toISOString().slice(0, 10);
}

// 每日快照：当天还没存过，就把"写入前"的云端数据存一份（= 当天开工前 / 昨日收工时的状态）
async function ensureDailySnapshot(kv, current) {
  if (!current.db) return;
  const day = todayKey(new Date());
  const key = SNAP_PREFIX + day;
  try {
    const exists = await kv.get(key, 'json');
    if (exists) return;
    const snap = {
      date: day,
      version: current.version,
      updatedAt: current.updatedAt,
      savedBy: current.savedBy || '',
      savedAt: Date.now(),
      db: current.db,
    };
    await kv.put(key, JSON.stringify(snap));
  } catch (e) {
    console.error('snapshot error:', e);
  }
}

// 清理超过保留天数的快照
async function pruneSnapshots(kv) {
  try {
    const list = await kv.list({ prefix: SNAP_PREFIX });
    const keys = (list.keys || []).map(k => k.name).sort().reverse();
    const stale = keys.slice(SNAP_KEEP_DAYS);
    for (const k of stale) {
      await kv.delete(k);
    }
  } catch (e) {
    console.error('prune error:', e);
  }
}

// GET /api/db — 拉取云端最新数据 / 列出快照 / 读取某天快照
export async function onRequestGet(context) {
  const kv = context.env.FZ_PRODUCTION_DB;
  if (!kv) {
    return jsonResponse({ error: 'kv_not_bound', message: 'KV 命名空间 FZ_PRODUCTION_DB 未绑定，请在 Pages 项目设置中配置' }, 500);
  }

  const url = new URL(context.request.url);

  // 列出全部每日快照
  if (url.searchParams.get('history') === '1') {
    let keys = [];
    try {
      const list = await kv.list({ prefix: SNAP_PREFIX });
      keys = (list.keys || []).map(k => k.name).sort().reverse();
    } catch (e) {}
    const snapshots = [];
    for (const name of keys) {
      const s = await kv.get(name, 'json');
      if (!s) continue;
      snapshots.push({
        date: s.date || name.slice(SNAP_PREFIX.length),
        version: s.version || 0,
        updatedAt: s.updatedAt || 0,
        savedBy: s.savedBy || '',
        savedAt: s.savedAt || 0,
        counts: countsOf(s.db),
      });
    }
    const current = await readData(kv);
    return jsonResponse({
      current: { version: current.version, updatedAt: current.updatedAt, counts: countsOf(current.db) },
      snapshots,
    });
  }

  // 读取指定日期的快照
  const hist = url.searchParams.get('hist');
  if (hist) {
    const s = await kv.get(SNAP_PREFIX + hist, 'json');
    if (!s) return jsonResponse({ error: 'snapshot_not_found', message: '该日期没有快照：' + hist }, 404);
    return jsonResponse({ date: s.date, version: s.version, updatedAt: s.updatedAt, db: s.db });
  }

  const data = await readData(kv);
  return jsonResponse({
    version: data.version,
    updatedAt: data.updatedAt,
    db: data.db,
  });
}

// PUT /api/db — 推送本地数据到云端（乐观锁）
export async function onRequestPut(context) {
  const kv = context.env.FZ_PRODUCTION_DB;
  if (!kv) {
    return jsonResponse({ error: 'kv_not_bound', message: 'KV 命名空间 FZ_PRODUCTION_DB 未绑定，请在 Pages 项目设置中配置' }, 500);
  }

  // 读取 If-Version 头（客户端当前持有的版本号）
  const ifVersion = parseInt(context.request.headers.get('If-Version') || '0', 10) || 0;

  // 读取请求体
  let body;
  try {
    body = await context.request.json();
  } catch (e) {
    return jsonResponse({ error: 'invalid_json', message: '请求体不是有效的 JSON' }, 400);
  }

  if (!body || !body.db) {
    return jsonResponse({ error: 'missing_db', message: '请求体缺少 db 字段' }, 400);
  }

  // 读取当前云端数据，做版本校验
  const current = await readData(kv);

  // 版本冲突：客户端版本号与云端不一致，说明有其他人先更新了
  if (current.version > 0 && ifVersion !== current.version) {
    return jsonResponse({
      error: 'conflict',
      version: current.version,
      updatedAt: current.updatedAt,
      db: current.db,
    }, 409);
  }

  // 骤减保护：三车间记录总数突然掉到云端的一半以下，拒绝写入（防止旧数据整体覆盖）
  if (current.db && current.version > 0) {
    const oldTotal = totalRecords(countsOf(current.db));
    const newTotal = totalRecords(countsOf(body.db));
    const force = context.request.headers.get('X-Force-Save') === '1';
    if (!force && oldTotal >= 20 && newTotal < oldTotal * SHRINK_GUARD_RATIO) {
      return jsonResponse({
        error: 'shrink_guard',
        message: '云端现有 ' + oldTotal + ' 条车间记录，本次提交仅 ' + newTotal + ' 条，已拒绝写入以防数据丢失。如确需删除请联络管理员核对。',
        version: current.version,
        updatedAt: current.updatedAt,
        counts: countsOf(current.db),
      }, 409);
    }
  }

  // 每天第一次写入前，先留一份"当日开工前"的快照
  await ensureDailySnapshot(kv, current);

  // 版本匹配，写入新数据
  const newVersion = current.version + 1;
  const newUpdatedAt = Date.now();
  const newData = {
    version: newVersion,
    updatedAt: newUpdatedAt,
    db: body.db,
    savedBy: body.savedBy || '',
  };

  await writeData(kv, newData);

  // 偶尔清理过期快照（不阻塞返回）
  try {
    const day = new Date().getUTCDate();
    if (day % 5 === 0) context.waitUntil(pruneSnapshots(kv));
  } catch (e) {}

  return jsonResponse({
    version: newVersion,
    updatedAt: newUpdatedAt,
  });
}

// OPTIONS /api/db — CORS 预检
export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

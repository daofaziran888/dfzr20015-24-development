// 离线影像补传凭证与影像相册。
//
// 设计要点（对应离线续办需求）：
// - 每次拍摄先在草稿（localStorage）登记“影像补传凭证”（token + 元数据），
//   再把影像本体持久化进 IndexedDB 相册；任一环节中断，重开后都能对账。
// - 相册里的影像以 token 为主键，同一凭证续传始终覆盖同一条记录，
//   被正式巡检记录引用时走幂等 claim，不会产生第二份正式影像。
// - 草稿里的证据状态只有两种：available（相册确有持久影像）/ pending（仅凭证、待补传）。
//   纯函数部分不碰 DOM 与存储，便于单元测试。

export const DRAFT_KEY = "field-notebook-draft";
export const DB_NAME = "field-notebook-v1";
export const DB_VERSION = 2;
export const OBSERVATION_STORE = "observations";
export const PHOTO_STORE = "photos";

export const PHOTO_STATUS = Object.freeze({
  AVAILABLE: "available", // 可用照片：相册中已有持久影像
  PENDING: "pending", // 仍待补：只有补传凭证，影像未持久化
  CLAIMED: "claimed", // 已计入正式巡检材料
});

// ---------- 纯规则 ----------

export function createPhotoToken() {
  return `photo_${crypto.randomUUID()}`;
}

export function isPointVerifiable(point) {
  return (
    !!point &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon) &&
    Number.isFinite(point.accuracy) &&
    point.accuracy >= 0
  );
}

// 同一张物理影像的判定依据：文件名 + 字节数一致即视为同一来源。
export function photoDedupeKey(fileName, fileSize) {
  return `${fileSize}::${fileName}`;
}

export function isSameFileCredential(left, right) {
  return (
    !!left &&
    !!right &&
    left.fileName === right.fileName &&
    left.fileSize === right.fileSize
  );
}

export function createEvidence({ token, file, capturedAt, point }) {
  return {
    token,
    fileName: file.name,
    fileType: file.type || "image/jpeg",
    fileSize: file.size,
    capturedAt,
    point: point || null,
    status: PHOTO_STATUS.PENDING,
  };
}

export function normalizeDraft(raw) {
  const draft = {
    id: raw?.id || crypto.randomUUID(),
    point: raw?.point || null,
    site: raw?.site || "",
    note: raw?.note || "",
    createdAt: raw?.createdAt || new Date().toISOString(),
    photos: Array.isArray(raw?.photos) ? raw.photos : [],
    observationId: raw?.observationId || null,
  };
  draft.photos = draft.photos.map((evidence) => ({
    token: evidence.token,
    fileName: evidence.fileName || "",
    fileType: evidence.fileType || "image/jpeg",
    fileSize: Number(evidence.fileSize) || 0,
    capturedAt: evidence.capturedAt || draft.createdAt,
    point: evidence.point || null,
    status:
      evidence.status === PHOTO_STATUS.AVAILABLE
        ? PHOTO_STATUS.AVAILABLE
        : PHOTO_STATUS.PENDING,
  }));
  return draft;
}

export function evidenceReady(evidence) {
  return (
    evidence.status === PHOTO_STATUS.AVAILABLE &&
    isPointVerifiable(evidence.point)
  );
}

// 重新确认记录前的全部阻断原因；返回空数组才允许提交为巡检材料。
export function draftBlockers(draft) {
  const blockers = [];
  if (!draft.site || !draft.site.trim() || !draft.note || !draft.note.trim()) {
    blockers.push("请填写点位和笔记");
  }
  if (!draft.photos.length) {
    blockers.push("请至少拍摄或选择一张现场影像");
  }
  for (const evidence of draft.photos) {
    if (evidence.status !== PHOTO_STATUS.AVAILABLE) {
      blockers.push(
        `影像「${evidence.fileName}」保存未完成，请通过相册续办补传后再确认`,
      );
    } else if (!isPointVerifiable(evidence.point)) {
      blockers.push(
        `影像「${evidence.fileName}」缺少可核对的拍摄点，请先记录当前位置`,
      );
    }
  }
  return blockers;
}

// 用相册持久数据与草稿凭证对账，返回新的证据列表（不改入参）。
// - 相册按 token 找到影像：恢复为可用（覆盖“已写入但未显示就关机”的情形）。
// - token 找不到、但相册存在同文件名同大小的影像（同一图片被接收两次）：
//   复用既有凭证，保证一张物理影像只对应一个 token。
// - 相册也没有：保持待补，等待续办。
// - 草稿已有定位而证据缺拍摄点时，回填拍摄点快照。
export function reconcileDraftWithAlbum(draft, albumPhotos) {
  const byToken = new Map();
  const byDedupe = new Map();
  for (const photo of albumPhotos) {
    byToken.set(photo.token, photo);
    const key = photoDedupeKey(photo.fileName, photo.fileSize);
    if (!byDedupe.has(key)) byDedupe.set(key, photo);
  }
  return draft.photos.map((evidence) => {
    let record = byToken.get(evidence.token);
    if (!record) {
      const sameSource = byDedupe.get(
        photoDedupeKey(evidence.fileName, evidence.fileSize),
      );
      if (
        sameSource &&
        (sameSource.draftId == null || sameSource.draftId === draft.id)
      ) {
        record = sameSource;
      }
    }
    // 合并到同一相册凭证的重复证据都标记为可用；token 去重在提交时统一处理。
    const token = record ? record.token : evidence.token;
    const status = record ? PHOTO_STATUS.AVAILABLE : PHOTO_STATUS.PENDING;
    const point = evidence.point || draft.point || null;
    return { ...evidence, token, status, point };
  });
}

// 提交时使用的正式影像凭证列表：同一相册影像可能对应多条重复证据，按 token 去重。
export function uniquePhotoTokens(evidenceList) {
  return [...new Set(evidenceList.map((evidence) => evidence.token))];
}

// 提交无响应后重开：按 observationId 或任一影像凭证找回“其实已落盘”的正式记录。
export function findCommittedObservation(observations, draft) {
  const tokens = new Set(draft.photos.map((evidence) => evidence.token));
  return (
    observations.find((row) => row.id === draft.observationId) ||
    observations.find((row) =>
      (row.photoTokens || []).some((token) => tokens.has(token)),
    ) ||
    null
  );
}

// ---------- IndexedDB 持久化 ----------

let dbPromise;

export function openNotebookDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OBSERVATION_STORE)) {
        db.createObjectStore(OBSERVATION_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(PHOTO_STORE)) {
        const store = db.createObjectStore(PHOTO_STORE, { keyPath: "token" });
        store.createIndex("draftId", "draftId", { unique: false });
        store.createIndex("observationId", "observationId", {
          unique: false,
        });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(new Error("本机影像库被其他页面占用，请关闭后重试"));
  });
  return dbPromise;
}

function withStore(storeName, mode, worker) {
  return openNotebookDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        let result;
        const done = (value) => {
          result = value;
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
        tx.onerror = () => reject(tx.error);
        worker(tx.objectStore(storeName), done);
      }),
  );
}

// 影像写入相册。续传沿用同一 token，put 天然覆盖，不会新增第二条。
export function putPhoto(record) {
  const row = {
    token: record.token,
    binary: record.binary, // Blob（浏览器）或结构化克隆支持的二进制（测试）
    fileName: record.fileName,
    fileType: record.fileType,
    fileSize: record.fileSize,
    capturedAt: record.capturedAt,
    status: record.status || PHOTO_STATUS.AVAILABLE,
    draftId: record.draftId ?? null,
    observationId: record.observationId ?? null,
    updatedAt: new Date().toISOString(),
  };
  return withStore(PHOTO_STORE, "readwrite", (store, done) =>
    done(store.put(row)),
  );
}

export function getPhoto(token) {
  return withStore(PHOTO_STORE, "readonly", (store, done) => {
    const request = store.get(token);
    request.onsuccess = () => done(request.result || null);
    request.onerror = () => done(null);
  });
}

export function getAllPhotos() {
  return withStore(PHOTO_STORE, "readonly", (store, done) => {
    const request = store.getAll();
    request.onsuccess = () => done(request.result);
  });
}

export function putObservation(row) {
  return withStore(OBSERVATION_STORE, "readwrite", (store, done) =>
    done(store.put(row)),
  );
}

export function getObservations() {
  return withStore(OBSERVATION_STORE, "readonly", (store, done) => {
    const request = store.getAll();
    request.onsuccess = () =>
      done(
        request.result.sort((a, b) => b.created.localeCompare(a.created)),
      );
  });
}

// 凭证被正式记录引用：幂等。同一 token 重复提交只保留一份正式影像。
export async function claimPhoto(token, observationId) {
  const existing = await getPhoto(token);
  if (!existing) return { changed: false, found: false };
  if (
    existing.status === PHOTO_STATUS.CLAIMED &&
    existing.observationId === observationId
  ) {
    return { changed: false, found: true };
  }
  await putPhoto({ ...existing, status: PHOTO_STATUS.CLAIMED, observationId });
  return { changed: true, found: true };
}

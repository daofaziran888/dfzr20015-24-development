import { $, list, action, notify } from "./client.js";
import {
  DRAFT_KEY,
  PHOTO_STATUS,
  createPhotoToken,
  createEvidence,
  normalizeDraft,
  isPointVerifiable,
  isSameFileCredential,
  photoDedupeKey,
  draftBlockers,
  reconcileDraftWithAlbum,
  uniquePhotoTokens,
  findCommittedObservation,
  openNotebookDB,
  putPhoto,
  getAllPhotos,
  getPhoto,
  getObservations,
  putObservation,
  claimPhoto,
} from "./photo-store.js";

// 初始化影像相册库（含从 v1 到 v2 的升级，老 observations 数据保留）。
const database = openNotebookDB();

// ---------- 草稿：localStorage 只放元数据与补传凭证，影像本体在 IndexedDB ----------
let draft = loadDraft();

function loadDraft() {
  try {
    return normalizeDraft(JSON.parse(localStorage.getItem(DRAFT_KEY) || "{}"));
  } catch {
    notify("未能恢复上次草稿，已新建草稿", true);
    return normalizeDraft({});
  }
}

function persistDraft() {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}

function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}

// ---------- 表单回填：原备注、采集时间、拍摄点都要能找回 ----------
$("site").value = draft.site;
$("note").value = draft.note;
$("location").textContent = coordinates(draft.point);

function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  persistDraft();
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);

action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  // 已有影像但当时缺拍摄点的，补记同一拍摄点快照，供提交前核对。
  for (const evidence of draft.photos) {
    if (!evidence.point) evidence.point = draft.point;
  }
  $("location").textContent = coordinates(draft.point);
  persistDraft();
  notify("定位已加入草稿");
});

// ---------- 影像拍摄/选择：先落凭证，再持久化影像 ----------
const photoInput = $("photo");
photoInput.addEventListener("change", async (event) => {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  await ingestPhoto(file, draft.point);
});

async function ingestPhoto(file, point, resumeToken = null) {
  // 同一张图可能被接收两次（无响应后重开再选一次）：同一凭证或同一文件不重复建档。
  const existing = draft.photos.find(
    (evidence) =>
      (resumeToken && evidence.token === resumeToken) ||
      isSameFileCredential(evidence, {
        fileName: file.name,
        fileSize: file.size,
      }),
  );
  const token = existing ? existing.token : createPhotoToken();
  const capturedAt = new Date(
    Number.isFinite(file.lastModified) && file.lastModified > 0
      ? file.lastModified
      : Date.now(),
  ).toISOString();
  const evidence = createEvidence({ token, file, capturedAt, point });

  if (!existing) {
    // 第一步：凭证先入草稿。即使下一步关机，重开后也能凭它定位待补来源。
    draft.photos.push(evidence);
    persistDraft();
  } else {
    Object.assign(existing, evidence);
    persistDraft();
  }

  // 第二步：影像写入相册。写成功前应用被杀掉，凭证保留 pending，重开走续办。
  try {
    await database;
    await putPhoto({
      token,
      binary: file,
      fileName: file.name,
      fileType: file.type || "image/jpeg",
      fileSize: file.size,
      capturedAt,
      status: PHOTO_STATUS.AVAILABLE,
      draftId: draft.id,
    });
    const target = draft.photos.find((item) => item.token === token);
    if (target) target.status = PHOTO_STATUS.AVAILABLE;
    persistDraft();
    renderPhotos();
    notify(
      existing
        ? `影像「${file.name}」续传完成，仍为同一份影像`
        : `影像「${file.name}」已存入本机相册`,
    );
  } catch (err) {
    renderPhotos();
    notify(
      `影像「${file.name}」尚未完成保存，请在下方“待补影像”里续办：${err.message || err}`,
      true,
    );
  }
}

// ---------- 待补影像续办：由相册提供补传凭证，重选同一张图 ----------
function resumePhoto(token) {
  const evidence = draft.photos.find((item) => item.token === token);
  if (!evidence) return;
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.capture = "environment";
  input.addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    if (!isSameFileCredential(evidence, { fileName: file.name, fileSize: file.size })) {
      notify(
        `请选择原来那张「${evidence.fileName}」（${evidence.fileSize} 字节）续传，换图请先删除待补凭证后重新拍摄`,
        true,
      );
      return;
    }
    await ingestPhoto(file, evidence.point || draft.point, token);
  });
  input.click();
}

function removeEvidence(token) {
  draft.photos = draft.photos.filter((item) => item.token !== token);
  persistDraft();
  renderPhotos();
}

// ---------- 渲染：明确区分可用照片与仍待补的来源 ----------
const photoList = $("photos");
let thumbUrls = [];

async function renderPhotos() {
  thumbUrls.forEach(URL.revokeObjectURL);
  thumbUrls = [];
  photoList.replaceChildren();
  const album = await getAllPhotos().catch(() => []);
  const byDedupe = new Map(
    album.map((photo) => [
      photoDedupeKey(photo.fileName, photo.fileSize),
      photo,
    ]),
  );
  for (const evidence of draft.photos) {
    const card = document.createElement("article");
    card.className = `photo-card ${evidence.status === PHOTO_STATUS.AVAILABLE ? "ok" : "todo"}`;
    const head = document.createElement("div");
    head.className = "photo-head";
    const name = document.createElement("strong");
    name.textContent = evidence.fileName;
    const badge = document.createElement("span");
    badge.className = "badge";
    const verifiable = isPointVerifiable(evidence.point);
    if (evidence.status === PHOTO_STATUS.AVAILABLE) {
      badge.textContent = verifiable ? "可用 · 拍摄点已核对" : "可用 · 缺拍摄点";
      badge.classList.toggle("warn", !verifiable);
    } else {
      badge.textContent = "待补传";
      badge.classList.add("warn");
    }
    head.append(name, badge);

    const meta = document.createElement("small");
    meta.textContent = `凭证 ${evidence.token} · 采集于 ${new Date(evidence.capturedAt).toLocaleString()} · ${coordinates(evidence.point)}`;
    card.append(head, meta);

    if (evidence.status === PHOTO_STATUS.AVAILABLE) {
      const record =
        album.find((photo) => photo.token === evidence.token) ||
        byDedupe.get(photoDedupeKey(evidence.fileName, evidence.fileSize));
      if (record) {
        try {
          const url = URL.createObjectURL(record.binary);
          thumbUrls.push(url);
          const img = document.createElement("img");
          img.alt = evidence.fileName;
          img.src = url;
          card.append(img);
        } catch {
          // 影像本体损坏或环境不支持 Blob URL 时，凭证与状态仍可正常办理。
          const broken = document.createElement("small");
          broken.textContent = "缩略图暂不可用，影像凭证仍有效";
          card.append(broken);
        }
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "secondary small";
      remove.textContent = "移出本次巡检";
      remove.addEventListener("click", () => removeEvidence(evidence.token));
      card.append(remove);
    } else {
      const hint = document.createElement("p");
      hint.textContent =
        "应用在保存完成前退出，影像本体未入库；相册保留了补传凭证，请重新选择原照片续办。";
      const row = document.createElement("div");
      row.className = "controls";
      const resume = document.createElement("button");
      resume.type = "button";
      resume.className = "small";
      resume.textContent = "从相册续办此影像";
      resume.addEventListener("click", () => resumePhoto(evidence.token));
      const discard = document.createElement("button");
      discard.type = "button";
      discard.className = "secondary small";
      discard.textContent = "放弃此凭证";
      discard.addEventListener("click", () => removeEvidence(evidence.token));
      row.append(resume, discard);
      card.append(hint, row);
    }
    photoList.append(card);
  }
}

// ---------- 重开对账：草稿凭证与相册持久影像保持一致 ----------
async function reconcileOnLaunch() {
  await database;
  const album = await getAllPhotos();
  draft.photos = reconcileDraftWithAlbum(draft, album);
  persistDraft();
  renderPhotos();

  // 保存请求已落盘但操作者没看到结果：恢复办理结果并清空表单，不重复生成记录。
  const committed = findCommittedObservation(await getObservations(), draft);
  if (committed) {
    await adoptCommitted(committed);
  }
}

function startNewDraft() {
  draft = normalizeDraft({});
  $("form").reset();
  $("location").textContent = coordinates(null);
  persistDraft();
  renderPhotos();
}

async function adoptCommitted(row) {
  await refresh();
  startNewDraft();
  notify("检测到上次提交已保存到本机，已为你恢复办理结果，未重复生成记录");
}

// ---------- 正式提交：影像与拍摄点都可核对后才算巡检材料，全程幂等 ----------
action($("form"), "submit", async () => {
  saveDraft();
  const blockers = draftBlockers(draft);
  if (blockers.length) throw new Error(blockers[0]);

  // 提交前再与相册对账一次，确保草稿显示的可用影像与持久照片一致。
  draft.photos = reconcileDraftWithAlbum(draft, await getAllPhotos());
  const secondPass = draftBlockers(draft);
  if (secondPass.length) throw new Error(secondPass[0]);

  // 先确定正式记录 id 并写回草稿：无响应后重开可凭 observationId 找回。
  const observationId = draft.observationId || crypto.randomUUID();
  draft.observationId = observationId;
  persistDraft();

  const committed = findCommittedObservation(await getObservations(), draft);
  if (committed) {
    await adoptCommitted(committed);
    return;
  }

  const row = {
    id: observationId,
    draftId: draft.id,
    site: draft.site.trim(),
    note: draft.note.trim(),
    point: draft.point,
    created: draft.createdAt, // 找回原采集时间，而非重新计时
    // 重复凭证可能对账到同一相册影像，去重保证一份正式影像只出现一次。
    photoTokens: uniquePhotoTokens(draft.photos),
  };
  await putObservation(row);
  // 同一凭证续传后再提交：claim 按 token 幂等，不会产生第二份正式影像。
  await Promise.all(
    row.photoTokens.map((token) => claimPhoto(token, observationId)),
  );

  startNewDraft();
  await refresh();
  notify("已保存在这台设备，影像已计入本次巡检材料");
});

// ---------- 本机日志 ----------
async function refresh() {
  const rows = await getObservations();
  list(
    rows,
    (el, row) => {
      const title = document.createElement("strong");
      const text = document.createElement("p");
      const meta = document.createElement("small");
      const photos = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${coordinates(row.point)}`;
      photos.textContent = `正式影像 ${row.photoTokens?.length || 0} 张（凭证唯一）`;
      el.append(title, text, meta, photos);
    },
    "本机尚无观察记录。",
  );
}

action($("export"), "click", async () => {
  const [observations, photos] = await Promise.all([
    getObservations(),
    getAllPhotos(),
  ]);
  const url = URL.createObjectURL(
    new Blob(
      [JSON.stringify({ observations, photos }, null, 2)],
      { type: "application/json" },
    ),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

reconcileOnLaunch()
  .then(refresh)
  .catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));

// 测试钩子：让单元测试可以驱动同一套运行时状态。
export const __testing = {
  get draft() {
    return draft;
  },
  resetDraft(next) {
    draft = normalizeDraft(next);
    persistDraft();
    renderPhotos();
  },
  ingestPhoto,
  resumePhoto,
  getPhoto,
};

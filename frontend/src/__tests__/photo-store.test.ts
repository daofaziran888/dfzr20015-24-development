/**
 * 离线影像补传凭证与续办流程测试
 * 对应需求：凭证先于影像落盘、重开对账、待补续办、同凭证幂等、唯一正式影像
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import {
  PHOTO_STATUS,
  createPhotoToken,
  createEvidence,
  normalizeDraft,
  isPointVerifiable,
  photoDedupeKey,
  isSameFileCredential,
  draftBlockers,
  reconcileDraftWithAlbum,
  uniquePhotoTokens,
  findCommittedObservation,
  openNotebookDB,
  putPhoto,
  getPhoto,
  getAllPhotos,
  putObservation,
  getObservations,
  claimPhoto,
} from "@desk/photo-store.js";
import type {
  NotebookDraft,
  PhotoEvidence,
  PhotoRecord,
} from "@desk/photo-store";

const point = { lat: 30.2841, lon: 120.1523, accuracy: 8 };
const fileMeta = { name: "rice-001.jpg", type: "image/jpeg", size: 1024 };

function evidence(overrides: Partial<PhotoEvidence> = {}): PhotoEvidence {
  return {
    token: createPhotoToken(),
    fileName: fileMeta.name,
    fileType: fileMeta.type,
    fileSize: fileMeta.size,
    capturedAt: "2026-12-03T02:00:00.000Z",
    point,
    status: PHOTO_STATUS.PENDING,
    ...overrides,
  };
}

function fullDraft(overrides: Partial<NotebookDraft> = {}): NotebookDraft {
  return normalizeDraft({
    id: crypto.randomUUID(),
    site: "南坡二号样点",
    note: "稻叶出现少量枯斑",
    point,
    createdAt: "2026-12-03T02:00:00.000Z",
    ...overrides,
  });
}

async function clearDB() {
  const db = await openNotebookDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["observations", "photos"], "readwrite");
    tx.objectStore("observations").clear();
    tx.objectStore("photos").clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

beforeEach(clearDB);

describe("normalizeDraft", () => {
  it("兼容没有影像的旧草稿并补全字段", () => {
    const draft = normalizeDraft({ site: "A", note: "B" });
    expect(draft.photos).toEqual([]);
    expect(draft.observationId).toBeNull();
    expect(typeof draft.createdAt).toBe("string");
    expect(draft.point).toBeNull();
  });

  it("非法状态回退为待补，合法状态保留", () => {
    const draft = normalizeDraft({
      photos: [
        evidence({ status: "available" as PhotoEvidence["status"] }),
        evidence({ status: "weird" as never }),
      ],
    });
    expect(draft.photos[0].status).toBe(PHOTO_STATUS.AVAILABLE);
    expect(draft.photos[1].status).toBe(PHOTO_STATUS.PENDING);
  });
});

describe("createEvidence 与拍摄点核对", () => {
  it("凭证初始为待补状态", () => {
    const made = createEvidence({
      token: "t1",
      file: fileMeta,
      capturedAt: "2026-12-03T02:00:00.000Z",
      point,
    });
    expect(made).toMatchObject({
      token: "t1",
      fileName: "rice-001.jpg",
      fileSize: 1024,
      status: PHOTO_STATUS.PENDING,
    });
  });

  it("拍摄点可核对的判定", () => {
    expect(isPointVerifiable(point)).toBe(true);
    expect(isPointVerifiable(null)).toBe(false);
    expect(isPointVerifiable({ lat: 1, lon: 2, accuracy: -1 })).toBe(false);
    expect(isPointVerifiable({ lat: NaN, lon: 2, accuracy: 1 })).toBe(false);
  });

  it("同文件凭证按文件名与字节数识别", () => {
    const a = evidence();
    expect(isSameFileCredential(a, { fileName: a.fileName, fileSize: a.fileSize })).toBe(true);
    expect(isSameFileCredential(a, { fileName: "other.jpg", fileSize: a.fileSize })).toBe(false);
    expect(photoDedupeKey(a.fileName, a.fileSize)).toBe("1024::rice-001.jpg");
  });
});

describe("draftBlockers 重新确认门槛", () => {
  it("没有影像不允许算作巡检材料", () => {
    expect(draftBlockers(fullDraft()).join(" ")).toContain("现场影像");
  });

  it("待补传影像阻断确认", () => {
    const draft = fullDraft({ photos: [evidence()] });
    expect(draftBlockers(draft).join(" ")).toContain("续办补传");
  });

  it("可用影像但缺拍摄点同样阻断", () => {
    const draft = fullDraft({
      photos: [evidence({ status: PHOTO_STATUS.AVAILABLE, point: null })],
    });
    expect(draftBlockers(draft).join(" ")).toContain("拍摄点");
  });

  it("影像与拍摄点都可核对后放行", () => {
    const draft = fullDraft({
      photos: [evidence({ status: PHOTO_STATUS.AVAILABLE })],
    });
    expect(draftBlockers(draft)).toEqual([]);
  });

  it("备注缺失仍阻断，保证原备注找回后才能确认", () => {
    const draft = fullDraft({
      note: "  ",
      photos: [evidence({ status: PHOTO_STATUS.AVAILABLE })],
    });
    expect(draftBlockers(draft).length).toBeGreaterThan(0);
  });
});

describe("reconcileDraftWithAlbum 重开对账", () => {
  it("相册按 token 找到影像：待补恢复为可用", () => {
    const pending = evidence();
    const draft = fullDraft({ photos: [pending] });
    const album: PhotoRecord[] = [
      {
        token: pending.token,
        binary: new Uint8Array([1, 2, 3]),
        fileName: pending.fileName,
        fileType: pending.fileType,
        fileSize: pending.fileSize,
        capturedAt: pending.capturedAt,
        status: PHOTO_STATUS.AVAILABLE,
        draftId: draft.id,
        observationId: null,
        updatedAt: "2026-12-03T02:01:00.000Z",
      },
    ];
    const result = reconcileDraftWithAlbum(draft, album);
    expect(result[0].status).toBe(PHOTO_STATUS.AVAILABLE);
    expect(result[0].token).toBe(pending.token);
  });

  it("相册没有影像：保持待补，等待续办", () => {
    const draft = fullDraft({ photos: [evidence()] });
    expect(reconcileDraftWithAlbum(draft, [])[0].status).toBe(PHOTO_STATUS.PENDING);
  });

  it("同一张图两次接收请求：同名同字节复用同一相册凭证", () => {
    const first = evidence();
    const second = evidence(); // 不同 token、同一文件
    const draft = fullDraft({ photos: [first, second] });
    const album: PhotoRecord[] = [
      {
        token: first.token,
        binary: new Uint8Array([9]),
        fileName: fileMeta.name,
        fileType: fileMeta.type,
        fileSize: fileMeta.size,
        capturedAt: "2026-12-03T02:00:00.000Z",
        status: PHOTO_STATUS.AVAILABLE,
        draftId: draft.id,
        observationId: null,
        updatedAt: "2026-12-03T02:01:00.000Z",
      },
    ];
    const result = reconcileDraftWithAlbum(draft, album);
    expect(result.every((item) => item.status === PHOTO_STATUS.AVAILABLE)).toBe(true);
    expect(new Set(result.map((item) => item.token)).size).toBe(1);
    // 提交列表按 token 去重，一份正式影像不会出现两次
    expect(uniquePhotoTokens(result)).toEqual([first.token]);
  });

  it("证据缺拍摄点时用草稿点位回填", () => {
    const draft = fullDraft({
      point,
      photos: [evidence({ point: null })],
    });
    const result = reconcileDraftWithAlbum(draft, []);
    expect(result[0].point).toEqual(point);
  });

  it("其他草稿的同名影像不被冒领", () => {
    const mine = evidence();
    const draft = fullDraft({ id: crypto.randomUUID(), photos: [mine] });
    const album: PhotoRecord[] = [
      {
        token: "someone-elses-token",
        binary: new Uint8Array([1]),
        fileName: mine.fileName,
        fileType: mine.fileType,
        fileSize: mine.fileSize,
        capturedAt: mine.capturedAt,
        status: PHOTO_STATUS.AVAILABLE,
        draftId: crypto.randomUUID(),
        observationId: null,
        updatedAt: "2026-12-03T02:01:00.000Z",
      },
    ];
    expect(reconcileDraftWithAlbum(draft, album)[0].status).toBe(PHOTO_STATUS.PENDING);
  });
});

describe("findCommittedObservation 无响应后找回提交结果", () => {
  it("优先按 observationId 找回", () => {
    const draft = fullDraft({ observationId: "obs-1" });
    const rows = [
      {
        id: "obs-1",
        site: "x",
        note: "y",
        point,
        created: draft.createdAt,
        photoTokens: [],
      },
    ];
    expect(findCommittedObservation(rows, draft)?.id).toBe("obs-1");
  });

  it("observationId 缺失时按影像凭证找回", () => {
    const made = evidence();
    const draft = fullDraft({ photos: [made] });
    const rows = [
      {
        id: "obs-2",
        site: "x",
        note: "y",
        point,
        created: draft.createdAt,
        photoTokens: [made.token],
      },
    ];
    expect(findCommittedObservation(rows, draft)?.id).toBe("obs-2");
    expect(findCommittedObservation([], draft)).toBeNull();
  });
});

describe("IndexedDB 相册与正式影像幂等", () => {
  it("照片写入后可按凭证读回，续传覆盖同一条记录", async () => {
    const token = createPhotoToken();
    await putPhoto({
      token,
      binary: new Uint8Array([1, 2]),
      fileName: "a.jpg",
      fileType: "image/jpeg",
      fileSize: 2,
      capturedAt: "2026-12-03T02:00:00.000Z",
      status: PHOTO_STATUS.AVAILABLE,
      draftId: "d1",
    });
    await putPhoto({
      token,
      binary: new Uint8Array([3, 4]),
      fileName: "a.jpg",
      fileType: "image/jpeg",
      fileSize: 2,
      capturedAt: "2026-12-03T02:00:00.000Z",
      status: PHOTO_STATUS.AVAILABLE,
      draftId: "d1",
    });
    const photos = await getAllPhotos();
    expect(photos).toHaveLength(1);
    const back = await getPhoto(token);
    expect(back?.binary).toEqual(new Uint8Array([3, 4]));
  });

  it("claim 幂等：同一凭证续传后再提交不产生第二份正式影像", async () => {
    const token = createPhotoToken();
    await putPhoto({
      token,
      binary: new Uint8Array([1]),
      fileName: "a.jpg",
      fileType: "image/jpeg",
      fileSize: 1,
      capturedAt: "2026-12-03T02:00:00.000Z",
      status: PHOTO_STATUS.AVAILABLE,
      draftId: "d1",
    });
    const first = await claimPhoto(token, "obs-9");
    const second = await claimPhoto(token, "obs-9");
    expect(first).toEqual({ changed: true, found: true });
    expect(second).toEqual({ changed: false, found: true });
    const photos = await getAllPhotos();
    expect(photos).toHaveLength(1);
    expect(photos[0].status).toBe(PHOTO_STATUS.CLAIMED);
    expect(photos[0].observationId).toBe("obs-9");
    expect(await claimPhoto("missing-token", "obs-9")).toEqual({
      changed: false,
      found: false,
    });
  });

  it("观察记录按创建时间倒序读取", async () => {
    await putObservation({
      id: "o1",
      site: "a",
      note: "b",
      point,
      created: "2026-12-01T00:00:00.000Z",
      photoTokens: [],
    });
    await putObservation({
      id: "o2",
      site: "a",
      note: "b",
      point,
      created: "2026-12-02T00:00:00.000Z",
      photoTokens: [],
    });
    const rows = await getObservations();
    expect(rows.map((row) => row.id)).toEqual(["o2", "o1"]);
  });
});

describe("端到端：同地块离线拍照、无响应关机、重开续办、再次提交", () => {
  it("草稿与相册最终只有唯一影像或明确待补", async () => {
    // 第一次办理：填写地块与备注、定位、拍照
    const draft = fullDraft();
    const made = evidence({ point });
    draft.photos = [made];
    expect(draftBlockers(draft).join(" ")).toContain("续办补传");

    // 应用在显示完成前关机：影像未入相册，凭证已在草稿
    let reconciled = reconcileDraftWithAlbum(draft, await getAllPhotos());
    expect(reconciled[0].status).toBe(PHOTO_STATUS.PENDING);

    // 重开后续办：同一凭证写入相册（不换 token）
    await putPhoto({
      token: made.token,
      binary: new Uint8Array([7, 8, 9]),
      fileName: made.fileName,
      fileType: made.fileType,
      fileSize: made.fileSize,
      capturedAt: made.capturedAt,
      status: PHOTO_STATUS.AVAILABLE,
      draftId: draft.id,
    });
    reconciled = reconcileDraftWithAlbum(draft, await getAllPhotos());
    expect(reconciled[0].status).toBe(PHOTO_STATUS.AVAILABLE);
    draft.photos = reconciled;
    expect(draftBlockers(draft)).toEqual([]);

    // 再次提交（第一次保存请求尚无响应）
    const observationId = crypto.randomUUID();
    draft.observationId = observationId;
    await putObservation({
      id: observationId,
      draftId: draft.id,
      site: draft.site,
      note: draft.note,
      point: draft.point,
      created: draft.createdAt,
      photoTokens: draft.photos.map((item) => item.token),
    });
    await Promise.all(
      draft.photos.map((item) => claimPhoto(item.token, observationId)),
    );

    // 又一次重开：按 observationId 找回已落盘记录，不重复提交
    const committed = findCommittedObservation(await getObservations(), draft);
    expect(committed?.id).toBe(observationId);
    await Promise.all(
      draft.photos.map((item) => claimPhoto(item.token, observationId)),
    );

    const photos = await getAllPhotos();
    const observations = await getObservations();
    expect(photos).toHaveLength(1);
    expect(photos[0].token).toBe(made.token);
    expect(photos[0].status).toBe(PHOTO_STATUS.CLAIMED);
    expect(observations).toHaveLength(1);
    expect(observations[0].photoTokens).toEqual([made.token]);
    // 原备注与采集时间都找回了
    expect(observations[0].note).toBe("稻叶出现少量枯斑");
    expect(observations[0].created).toBe("2026-12-03T02:00:00.000Z");
  });
});

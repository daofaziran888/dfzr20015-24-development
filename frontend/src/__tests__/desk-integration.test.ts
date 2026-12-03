/**
 * 移动端入口（public/desk/main.js）集成测试
 * 用 happy-dom + fake-indexeddb 驱动真实的事件、localStorage 草稿与 IndexedDB 相册，
 * 覆盖：凭证先落盘、写入未完成关机、重开续办、幂等再提交、唯一正式影像。
 */
import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";

// Node 的 structuredClone 不保留 File/Blob 原型（fake-indexeddb 落盘后读回为普通对象），
// happy-dom 因此无法生成 Blob URL；浏览器中不存在此问题，测试里用桩替代。
const objectUrls: string[] = [];
URL.createObjectURL = vi.fn((obj: unknown) => {
  const url = `blob:stub/${objectUrls.length}`;
  objectUrls.push(url);
  return url;
});
URL.revokeObjectURL = vi.fn((url: string) => {
  const index = objectUrls.indexOf(url);
  if (index >= 0) objectUrls.splice(index, 1);
});

const point = { lat: 30.2841, lon: 120.1523, accuracy: 8 };
const DRAFT_KEY = "field-notebook-draft";
const FILE_BYTES = new Uint8Array([255, 216, 255, 224]);

function makeFile(name = "rice-001.jpg", size = FILE_BYTES.length) {
  const file = new File([FILE_BYTES], name, {
    type: "image/jpeg",
    lastModified: Date.UTC(2026, 11, 3, 2, 0, 0),
  });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function mountDesk() {
  document.body.innerHTML = `
    <form id="form">
      <input id="site" /><textarea id="note"></textarea>
      <input id="photo" type="file" accept="image/*" capture="environment" />
    </form>
    <button id="locate" type="button"></button>
    <small id="location"></small>
    <div id="photos"></div>
    <div id="items"></div>
    <output id="status"></output>
    <button id="export" type="button"></button>`;
}

async function flush(microtasks = 3) {
  for (let i = 0; i < microtasks; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function waitFor(predicate: () => boolean, tries = 20) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(predicate()).toBe(true);
}

async function launchDesk() {
  vi.resetModules();
  const desk = await import("@desk/main.js");
  await flush();
  return desk;
}

beforeEach(async () => {
  vi.resetModules();
  window.localStorage.clear();
  mountDesk();
  // fake-indexeddb 在同一进程内持久，逐测清空相册与正式记录，避免串扰
  const { openNotebookDB } = await import("@desk/photo-store.js");
  const db = await openNotebookDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["observations", "photos"], "readwrite");
    tx.objectStore("observations").clear();
    tx.objectStore("photos").clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
});

describe("移动端入口续办流程", () => {
  it("拍照后凭证先入草稿，相册影像可用时显示为已核对", async () => {
    await launchDesk();
    const input = document.getElementById("photo") as HTMLInputElement;
    const file = makeFile();
    Object.defineProperty(input, "files", {
      value: [file],
      configurable: true,
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));

    await waitFor(() => document.querySelectorAll(".photo-card").length === 1);
    const card = document.querySelector(".photo-card") as HTMLElement;
    expect(card.classList.contains("ok")).toBe(true);
    expect(card.querySelector(".badge")?.textContent).toContain("缺拍摄点");
    expect(card.querySelector("img")).toBeTruthy();
    expect(document.getElementById("status")?.textContent).toContain("相册");

    // 草稿中只存凭证与元数据，不存影像二进制
    const saved = JSON.parse(window.localStorage.getItem(DRAFT_KEY)!);
    expect(saved.photos).toHaveLength(1);
    expect(saved.photos[0].status).toBe("available");
    expect(saved.photos[0].binary).toBeUndefined();
  });

  it("保存未完成时关机：重开显示待补，续办后恢复可用，原备注与时间找回", async () => {
    // 模拟第一次办理留下的草稿：凭证在、影像没进相册（写完成前关机）
    const draft = {
      id: crypto.randomUUID(),
      site: "南坡二号样点",
      note: "稻叶出现少量枯斑",
      point,
      createdAt: "2026-12-03T02:00:00.000Z",
      observationId: null,
      photos: [
        {
          token: "photo_pending-1",
          fileName: "rice-001.jpg",
          fileType: "image/jpeg",
          fileSize: FILE_BYTES.length,
          capturedAt: "2026-12-03T02:00:00.000Z",
          point,
          status: "pending",
        },
      ],
    };
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    const desk = await launchDesk();

    // 表单找回原备注，影像区明确标为待补
    expect((document.getElementById("site") as HTMLInputElement).value).toBe(
      "南坡二号样点",
    );
    await waitFor(() => document.querySelectorAll(".photo-card.todo").length === 1);
    expect(document.querySelector(".photo-card .badge")?.textContent).toBe(
      "待补传",
    );

    // 点击续办：happy-dom 不弹文件选择器，直接走运行时的 ingest 通道（同一凭证）
    const file = makeFile();
    await desk.__testing.ingestPhoto(file, point, "photo_pending-1");
    await flush();

    expect(document.querySelectorAll(".photo-card.ok")).toHaveLength(1);
    expect(document.querySelectorAll(".photo-card.todo")).toHaveLength(0);
    const resumed = JSON.parse(window.localStorage.getItem(DRAFT_KEY)!);
    expect(resumed.photos[0].token).toBe("photo_pending-1"); // 凭证不换
    expect(resumed.photos[0].status).toBe("available");

    const photo = await desk.__testing.getPhoto("photo_pending-1");
    expect(photo).toBeTruthy();
    expect(photo?.fileName).toBe("rice-001.jpg");
  });

  it("再次提交后只有唯一正式影像；重开不重复生成记录", async () => {
    const draft = {
      id: crypto.randomUUID(),
      site: "南坡二号样点",
      note: "稻叶出现少量枯斑",
      point,
      createdAt: "2026-12-03T02:00:00.000Z",
      observationId: null,
      photos: [
        {
          token: "photo_submit-1",
          fileName: "rice-001.jpg",
          fileType: "image/jpeg",
          fileSize: FILE_BYTES.length,
          capturedAt: "2026-12-03T02:00:00.000Z",
          point,
          status: "available",
        },
      ],
    };
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    // 续办完成后的真实状态：相册里确有持久影像，与草稿凭证对账一致
    const { putPhoto } = await import("@desk/photo-store.js");
    await putPhoto({
      token: "photo_submit-1",
      binary: makeFile(),
      fileName: "rice-001.jpg",
      fileType: "image/jpeg",
      fileSize: FILE_BYTES.length,
      capturedAt: "2026-12-03T02:00:00.000Z",
      status: "available",
      draftId: draft.id,
    });
    const desk = await launchDesk();
    await waitFor(() => document.querySelectorAll(".photo-card.ok").length === 1);

    document.getElementById("form")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await waitFor(() => document.querySelectorAll("#items article").length === 1);

    expect(document.getElementById("status")?.textContent).toContain("巡检材料");
    expect(document.querySelectorAll("#items article small")[1]?.textContent).toContain(
      "正式影像 1 张",
    );

    // 相册中该凭证已被幂等认领为正式影像
    const photo = await desk.__testing.getPhoto("photo_submit-1");
    expect(photo?.status).toBe("claimed");

    // 草稿已换新，原采集时间落在正式记录上
    const after = JSON.parse(window.localStorage.getItem(DRAFT_KEY)!);
    expect(after.photos).toEqual([]);

    // 重开应用：不产生第二条观察记录，也没有触发“找回已提交记录”的提示
    await launchDesk();
    await flush();
    expect(document.querySelectorAll("#items article")).toHaveLength(1);
    expect(document.getElementById("status")?.textContent).not.toContain(
      "未重复生成记录",
    );
  });

  it("提交无响应后重开：找回已落盘记录并恢复办理结果，不重复建档", async () => {
    const token = "photo_crash-1";
    const draftId = crypto.randomUUID();
    const observationId = crypto.randomUUID();
    // 草稿停在“已分配 observationId、尚未看到结果”的状态
    window.localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({
        id: draftId,
        site: "北坡一号样点",
        note: "长势正常",
        point,
        createdAt: "2026-12-03T03:00:00.000Z",
        observationId,
        photos: [
          {
            token,
            fileName: "rice-002.jpg",
            fileType: "image/jpeg",
            fileSize: FILE_BYTES.length,
            capturedAt: "2026-12-03T03:00:00.000Z",
            point,
            status: "available",
          },
        ],
      }),
    );
    const {
      putPhoto,
      putObservation,
    } = await import("@desk/photo-store.js");
    await putPhoto({
      token,
      binary: makeFile("rice-002.jpg"),
      fileName: "rice-002.jpg",
      fileType: "image/jpeg",
      fileSize: FILE_BYTES.length,
      capturedAt: "2026-12-03T03:00:00.000Z",
      status: "available",
      draftId,
    });
    await putObservation({
      id: observationId,
      draftId,
      site: "北坡一号样点",
      note: "长势正常",
      point,
      created: "2026-12-03T03:00:00.000Z",
      photoTokens: [token],
    });

    await launchDesk();
    await waitFor(() => document.querySelectorAll("#items article").length === 1);

    expect(document.getElementById("status")?.textContent).toContain("未重复生成记录");
    // 表单已清空，草稿进入下一次办理
    const restarted = JSON.parse(window.localStorage.getItem(DRAFT_KEY)!);
    expect(restarted.photos).toEqual([]);
    expect(restarted.observationId).toBeNull();
    expect(document.querySelectorAll("#items article")).toHaveLength(1);
  });

  it("影像或拍摄点未核对时阻止确认", async () => {
    await launchDesk();
    (document.getElementById("site") as HTMLInputElement).value = "样点";
    (document.getElementById("note") as HTMLTextAreaElement).value = "备注";
    document.getElementById("form")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await flush();
    expect(document.getElementById("status")?.textContent).toContain("现场影像");
    expect(document.querySelectorAll("#items article")).toHaveLength(0);
  });
});

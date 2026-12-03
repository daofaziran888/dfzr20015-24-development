// public/desk/main.js 的测试钩子声明（页面入口本身无类型导出，仅集成测试使用）
import type { GeoPoint, PhotoRecord } from "./photo-store";

interface FileLike {
  name: string
  type: string
  size: number
  lastModified?: number
}

export const __testing: {
  readonly draft: {
    id: string
    point: GeoPoint | null
    site: string
    note: string
    createdAt: string
    observationId: string | null
    photos: Array<{
      token: string
      fileName: string
      fileType: string
      fileSize: number
      capturedAt: string
      point: GeoPoint | null
      status: "available" | "pending"
    }>
  }
  resetDraft: (next: Record<string, unknown> | null) => void
  ingestPhoto: (
    file: FileLike,
    point: GeoPoint | null,
    resumeToken?: string | null,
  ) => Promise<void>
  resumePhoto: (token: string) => void
  getPhoto: (token: string) => Promise<PhotoRecord | null>
}

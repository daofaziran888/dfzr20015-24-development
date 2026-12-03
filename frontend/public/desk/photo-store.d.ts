// photo-store.js 的类型声明，供 vue-tsc 类型检查与测试导入使用。
export const DRAFT_KEY: string
export const DB_NAME: string
export const DB_VERSION: number
export const OBSERVATION_STORE: string
export const PHOTO_STORE: string

export const PHOTO_STATUS: {
  readonly AVAILABLE: 'available'
  readonly PENDING: 'pending'
  readonly CLAIMED: 'claimed'
}

export interface GeoPoint {
  lat: number
  lon: number
  accuracy: number
}

export interface PhotoEvidence {
  token: string
  fileName: string
  fileType: string
  fileSize: number
  capturedAt: string
  point: GeoPoint | null
  status: 'available' | 'pending'
}

export interface NotebookDraft {
  id: string
  point: GeoPoint | null
  site: string
  note: string
  createdAt: string
  photos: PhotoEvidence[]
  observationId: string | null
}

export interface PhotoRecord {
  token: string
  binary: Blob | Uint8Array
  fileName: string
  fileType: string
  fileSize: number
  capturedAt: string
  status: 'available' | 'pending' | 'claimed'
  draftId: string | null
  observationId: string | null
  updatedAt: string
}

export interface ObservationRow {
  id: string
  site: string
  note: string
  point: GeoPoint | null
  created: string
  photoTokens: string[]
  draftId?: string
}

export function createPhotoToken(): string
export function isPointVerifiable(point: GeoPoint | null | undefined): boolean
export function photoDedupeKey(fileName: string, fileSize: number): string
export function isSameFileCredential(
  left: Pick<PhotoEvidence, 'fileName' | 'fileSize'> | null,
  right: Pick<PhotoEvidence, 'fileName' | 'fileSize'> | null,
): boolean
export function createEvidence(input: {
  token: string
  file: { name: string; type?: string; size: number }
  capturedAt: string
  point: GeoPoint | null
}): PhotoEvidence
export function normalizeDraft(raw: Partial<NotebookDraft> | null): NotebookDraft
export function evidenceReady(evidence: PhotoEvidence): boolean
export function draftBlockers(draft: NotebookDraft): string[]
export function reconcileDraftWithAlbum(
  draft: NotebookDraft,
  albumPhotos: PhotoRecord[],
): PhotoEvidence[]
export function uniquePhotoTokens(evidenceList: PhotoEvidence[]): string[]
export function findCommittedObservation(
  observations: ObservationRow[],
  draft: NotebookDraft,
): ObservationRow | null
export function openNotebookDB(): Promise<IDBDatabase>
export function putPhoto(record: Partial<PhotoRecord> & { token: string }): Promise<unknown>
export function getPhoto(token: string): Promise<PhotoRecord | null>
export function getAllPhotos(): Promise<PhotoRecord[]>
export function putObservation(row: ObservationRow): Promise<unknown>
export function getObservations(): Promise<ObservationRow[]>
export function claimPhoto(
  token: string,
  observationId: string,
): Promise<{ changed: boolean; found: boolean }>

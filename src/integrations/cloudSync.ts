import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import type { DomainId, StudioState } from '../types.ts';
import { auth, db, handleFirestoreError, OperationType } from './firebase.ts';

// Constants synchronized verbatim with firebase-blueprint.json
const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_ID_LEN = 128;
const MAX_EMAIL_LEN = 254;
const MAX_DISPLAY_NAME_LEN = 120;
const MAX_TITLE_LEN = 120;
const MAX_NOTE_LEN = 500;
const MAX_SUMMARY_LEN = 240;
const MAX_EXT_ID_LEN = 200;
const MAX_BM_TITLE_LEN = 160;
const MAX_MIME_LEN = 120;

export interface StudioSnapshotDTO {
  id: string;
  ownerId: string;
  title: string;
  domain: DomainId;
  note: string;
  cameraSummary: string;
  clipCount: number;
  status: 'active' | 'archived';
  createdAt?: string;
  updatedAt?: string;
}

export type WorkspaceBookmarkKind = 'drive' | 'sheet' | 'task' | 'chat';

export interface WorkspaceBookmarkDTO {
  id: string;
  ownerId: string;
  kind: WorkspaceBookmarkKind;
  externalId: string;
  title: string;
  mimeType: string;
  createdAt?: string;
}

function makeDocId(prefix: string): string {
  const clean = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'item';
  const rand = Math.random().toString(36).slice(2, 10);
  const raw = `${clean}_${Date.now().toString(36)}_${rand}`.slice(0, MAX_ID_LEN);
  return ID_PATTERN.test(raw) ? raw : `doc_${Date.now().toString(36)}`;
}

function fmtTimestamp(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof (value as Timestamp).toDate === 'function') {
    return (value as Timestamp).toDate().toISOString();
  }
  return undefined;
}

function requireUid(): string {
  const uid = auth.currentUser?.uid;
  if (!uid || !ID_PATTERN.test(uid)) {
    throw new Error('Sign in with a verified Google account to sync with Firestore.');
  }
  return uid;
}

function assertVerifiedEmail(): string {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) {
    throw new Error('Your Google account email must be verified before writing to Firestore.');
  }
  return (user.email || '').trim().slice(0, MAX_EMAIL_LEN);
}

export async function ensureUserProfile(preferredDomain: DomainId): Promise<void> {
  const uid = requireUid();
  const email = assertVerifiedEmail();
  const displayName = (auth.currentUser?.displayName || email.split('@')[0] || 'User')
    .trim()
    .slice(0, MAX_DISPLAY_NAME_LEN);
  const path = `users/${uid}`;
  const ref = doc(db, 'users', uid);

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        email,
        displayName,
        preferredDomain,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (existing.data().preferredDomain !== preferredDomain || existing.data().displayName !== displayName) {
      await updateDoc(ref, {
        displayName,
        preferredDomain,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function listSnapshots(): Promise<StudioSnapshotDTO[]> {
  const uid = requireUid();
  const path = `users/${uid}/snapshots`;
  try {
    const q = query(
      collection(db, 'users', uid, 'snapshots'),
      where('ownerId', '==', uid),
      orderBy('updatedAt', 'desc'),
      limit(30)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        ownerId: String(data.ownerId || ''),
        title: String(data.title || ''),
        domain: (data.domain || 'media') as DomainId,
        note: String(data.note || ''),
        cameraSummary: String(data.cameraSummary || ''),
        clipCount: Number(data.clipCount || 0),
        status: data.status === 'archived' ? 'archived' : 'active',
        createdAt: fmtTimestamp(data.createdAt),
        updatedAt: fmtTimestamp(data.updatedAt),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveSnapshot(
  state: StudioState,
  title: string,
  note: string
): Promise<StudioSnapshotDTO> {
  const uid = requireUid();
  assertVerifiedEmail();
  await ensureUserProfile(state.workspace.domain);

  const safeTitle = (title.trim() || `${state.project.name}`).slice(0, MAX_TITLE_LEN);
  const safeNote = note.trim().slice(0, MAX_NOTE_LEN);
  const cameraSummary = `${state.camera.deviceName} · ${state.camera.resolution} ${state.camera.fps}fps · ISO ${state.camera.iso} · ${state.camera.gimbal.mode}`
    .slice(0, MAX_SUMMARY_LEN);
  const clipCount = Math.max(0, Math.min(10000, state.timeline.clips.length));

  const id = makeDocId('snap');
  const path = `users/${uid}/snapshots/${id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'snapshots', id), {
      ownerId: uid,
      title: safeTitle,
      domain: state.workspace.domain,
      note: safeNote,
      cameraSummary,
      clipCount,
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return {
      id,
      ownerId: uid,
      title: safeTitle,
      domain: state.workspace.domain,
      note: safeNote,
      cameraSummary,
      clipCount,
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function archiveSnapshot(snapshotId: string): Promise<void> {
  const uid = requireUid();
  assertVerifiedEmail();
  const path = `users/${uid}/snapshots/${snapshotId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'snapshots', snapshotId), {
      status: 'archived',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteSnapshot(snapshotId: string): Promise<void> {
  const uid = requireUid();
  assertVerifiedEmail();
  const path = `users/${uid}/snapshots/${snapshotId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'snapshots', snapshotId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function listBookmarks(): Promise<WorkspaceBookmarkDTO[]> {
  const uid = requireUid();
  const path = `users/${uid}/workspaceItems`;
  try {
    const q = query(
      collection(db, 'users', uid, 'workspaceItems'),
      where('ownerId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(30)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        ownerId: String(data.ownerId || ''),
        kind: (data.kind || 'drive') as WorkspaceBookmarkKind,
        externalId: String(data.externalId || ''),
        title: String(data.title || ''),
        mimeType: String(data.mimeType || ''),
        createdAt: fmtTimestamp(data.createdAt),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveBookmark(
  kind: WorkspaceBookmarkKind,
  externalId: string,
  title: string,
  mimeType: string,
  preferredDomain: DomainId
): Promise<WorkspaceBookmarkDTO> {
  const uid = requireUid();
  assertVerifiedEmail();
  await ensureUserProfile(preferredDomain);

  const safeExtId = externalId.trim().slice(0, MAX_EXT_ID_LEN);
  const safeTitle = (title.trim() || safeExtId).slice(0, MAX_BM_TITLE_LEN);
  const safeMime = mimeType.trim().slice(0, MAX_MIME_LEN);
  const id = makeDocId(kind);
  const path = `users/${uid}/workspaceItems/${id}`;
  try {
    await setDoc(doc(db, 'users', uid, 'workspaceItems', id), {
      ownerId: uid,
      kind,
      externalId: safeExtId,
      title: safeTitle,
      mimeType: safeMime,
      createdAt: serverTimestamp(),
    });
    return {
      id,
      ownerId: uid,
      kind,
      externalId: safeExtId,
      title: safeTitle,
      mimeType: safeMime,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteBookmark(itemId: string): Promise<void> {
  const uid = requireUid();
  assertVerifiedEmail();
  const path = `users/${uid}/workspaceItems/${itemId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'workspaceItems', itemId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

import { FIREBASE_PROJECT_ID, getAccessToken } from './firebase.ts';

export class WorkspaceApiError extends Error {
  status: number;
  isAuthError: boolean;
  isChatAppMissing: boolean;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'WorkspaceApiError';
    this.status = status;
    this.isAuthError = status === 401;
    this.isChatAppMissing =
      status === 404 && /chat app not found|hangouts-chat|configure the app/i.test(message);
  }
}

export const CHAT_CONSOLE_URL = `https://console.cloud.google.com/apis/api/chat.googleapis.com/hangouts-chat?project=${encodeURIComponent(FIREBASE_PROJECT_ID)}`;

async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = getAccessToken();
  if (!token) {
    throw new WorkspaceApiError('Sign in with Google to access Workspace data.', 401);
  }
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...init, headers });
  if (res.status === 204) {
    return undefined as T;
  }
  let payload: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { message: text };
    }
  }
  if (!res.ok) {
    const errObj = payload as { error?: { message?: string } | string; message?: string } | null;
    const msg =
      (typeof errObj?.error === 'object' ? errObj.error?.message : errObj?.error) ||
      errObj?.message ||
      `Google API error (${res.status})`;
    throw new WorkspaceApiError(msg, res.status);
  }
  return payload as T;
}

// ============================================================================
// Google Drive API (v3)
// ============================================================================
export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
}

export async function listDriveFiles(search = '', mimeFilter = ''): Promise<DriveFile[]> {
  const clauses: string[] = ['trashed = false'];
  if (mimeFilter) {
    clauses.push(`mimeType = '${mimeFilter.replaceAll("'", "\\'")}'`);
  }
  if (search.trim()) {
    clauses.push(`name contains '${search.trim().replaceAll("'", "\\'")}'`);
  }
  const params = new URLSearchParams({
    pageSize: '20',
    orderBy: 'modifiedTime desc',
    q: clauses.join(' and '),
    fields: 'files(id,name,mimeType,modifiedTime,size,webViewLink)',
  });
  const data = await apiFetch<{ files?: DriveFile[] }>(
    `https://www.googleapis.com/drive/v3/files?${params.toString()}`
  );
  return data.files ?? [];
}

export async function createDriveJsonFile(name: string, content: Record<string, unknown>): Promise<DriveFile> {
  const token = getAccessToken();
  if (!token) {
    throw new WorkspaceApiError('Sign in with Google to save files to Drive.', 401);
  }
  const boundary = `chatcli_${Date.now()}`;
  const metadata = { name: name.endsWith('.json') ? name : `${name}.json`, mimeType: 'application/json' };
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(content, null, 2)}\r\n` +
    `--${boundary}--`;

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,modifiedTime,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    let msg = `Drive upload failed (${res.status})`;
    try {
      const parsed = JSON.parse(errText) as { error?: { message?: string } };
      if (parsed.error?.message) msg = parsed.error.message;
    } catch {
      /* ignore parse error */
    }
    throw new WorkspaceApiError(msg, res.status);
  }
  return (await res.json()) as DriveFile;
}

export async function deleteDriveFile(fileId: string): Promise<void> {
  await apiFetch<void>(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
  });
}

// ============================================================================
// Google Picker API (client-side widget — no developer key)
// ============================================================================
declare global {
  interface Window {
    gapi?: {
      load: (name: string, options: { callback: () => void; onerror?: () => void }) => void;
    };
    google?: {
      picker?: {
        ViewId: { DOCS: string; SPREADSHEETS: string };
        Action: { PICKED: string; CANCEL: string };
        PickerBuilder: new () => {
          addView: (view: string) => unknown;
          setOAuthToken: (token: string) => unknown;
          setCallback: (cb: (data: PickerCallbackData) => void) => unknown;
          setOrigin: (origin: string) => unknown;
          build: () => { setVisible: (visible: boolean) => void };
        };
      };
    };
  }
}

interface PickerCallbackData {
  action: string;
  docs?: { id: string; name: string; mimeType: string; url?: string }[];
}

let gapiLoadingPromise: Promise<void> | null = null;

function loadGooglePickerScript(): Promise<void> {
  if (window.google?.picker) return Promise.resolve();
  if (gapiLoadingPromise) return gapiLoadingPromise;

  gapiLoadingPromise = new Promise<void>((resolve, reject) => {
    const onGapiReady = () => {
      if (!window.gapi) {
        reject(new Error('Google API loader failed to initialize.'));
        return;
      }
      window.gapi.load('picker', {
        callback: () => resolve(),
        onerror: () => reject(new Error('Failed to load Google Picker library.')),
      });
    };

    const existing = document.querySelector<HTMLScriptElement>('script[data-gapi-picker]');
    if (existing && window.gapi) {
      onGapiReady();
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://apis.google.com/js/api.js';
    script.async = true;
    script.defer = true;
    script.dataset.gapiPicker = 'true';
    script.onload = onGapiReady;
    script.onerror = () => {
      gapiLoadingPromise = null;
      reject(new Error('Could not load https://apis.google.com/js/api.js'));
    };
    document.head.appendChild(script);
  });

  return gapiLoadingPromise;
}

export async function openGooglePicker(viewKind: 'docs' | 'spreadsheets' = 'docs'): Promise<DriveFile | null> {
  const token = getAccessToken();
  if (!token) {
    throw new WorkspaceApiError('Sign in with Google before opening Picker.', 401);
  }
  await loadGooglePickerScript();
  const pickerNs = window.google?.picker;
  if (!pickerNs) {
    throw new Error('Google Picker is unavailable in this browser.');
  }

  const pickerOrigin =
    window.location.ancestorOrigins && window.location.ancestorOrigins.length > 0
      ? window.location.ancestorOrigins[window.location.ancestorOrigins.length - 1]
      : window.location.origin;

  return new Promise<DriveFile | null>((resolve) => {
    const viewId = viewKind === 'spreadsheets' ? pickerNs.ViewId.SPREADSHEETS : pickerNs.ViewId.DOCS;
    const builder = new pickerNs.PickerBuilder() as {
      addView: (v: string) => typeof builder;
      setOAuthToken: (t: string) => typeof builder;
      setCallback: (cb: (data: PickerCallbackData) => void) => typeof builder;
      setOrigin: (o: string) => typeof builder;
      build: () => { setVisible: (visible: boolean) => void };
    };
    const picker = builder
      .addView(viewId)
      .setOAuthToken(token)
      .setOrigin(pickerOrigin)
      .setCallback((data: PickerCallbackData) => {
        if (data.action === pickerNs.Action.PICKED && data.docs?.length) {
          const doc = data.docs[0];
          resolve({
            id: doc.id,
            name: doc.name,
            mimeType: doc.mimeType,
            webViewLink: doc.url,
          });
        } else if (data.action === pickerNs.Action.CANCEL) {
          resolve(null);
        }
      })
      .build();
    picker.setVisible(true);
  });
}

// ============================================================================
// Google Sheets API (v4) — always fetch metadata first (never hardcode Sheet1)
// ============================================================================
export interface SheetTabMeta {
  sheetId: number;
  title: string;
}

export interface SpreadsheetMeta {
  spreadsheetId: string;
  title: string;
  sheets: SheetTabMeta[];
}

export async function getSpreadsheetMeta(spreadsheetId: string): Promise<SpreadsheetMeta> {
  const data = await apiFetch<{
    spreadsheetId: string;
    properties?: { title?: string };
    sheets?: { properties?: { sheetId?: number; title?: string } }[];
  }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=spreadsheetId,properties.title,sheets.properties(sheetId,title)`
  );
  return {
    spreadsheetId: data.spreadsheetId,
    title: data.properties?.title || 'Untitled Spreadsheet',
    sheets: (data.sheets ?? []).map((s, idx) => ({
      sheetId: s.properties?.sheetId ?? idx,
      title: s.properties?.title || `Sheet ${idx + 1}`,
    })),
  };
}

export async function readSheetValues(spreadsheetId: string, sheetTitle: string, a1 = 'A1:H25'): Promise<string[][]> {
  const range = `${sheetTitle}!${a1}`;
  const data = await apiFetch<{ values?: string[][] }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`
  );
  return data.values ?? [];
}

export async function appendSheetRow(
  spreadsheetId: string,
  sheetTitle: string,
  values: string[]
): Promise<void> {
  const range = `${sheetTitle}!A1`;
  await apiFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED`,
    {
      method: 'POST',
      body: JSON.stringify({ values: [values] }),
    }
  );
}

// ============================================================================
// Google Tasks API (v1)
// ============================================================================
export interface GoogleTaskList {
  id: string;
  title: string;
}

export interface GoogleTask {
  id: string;
  title: string;
  notes?: string;
  status: 'needsAction' | 'completed';
  due?: string;
  updated?: string;
}

export async function listTaskLists(): Promise<GoogleTaskList[]> {
  const data = await apiFetch<{ items?: GoogleTaskList[] }>(
    'https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=20'
  );
  return data.items ?? [];
}

export async function listTasks(taskListId: string): Promise<GoogleTask[]> {
  const data = await apiFetch<{ items?: GoogleTask[] }>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks?showCompleted=true&maxResults=50`
  );
  return data.items ?? [];
}

export async function createTask(taskListId: string, title: string, notes = ''): Promise<GoogleTask> {
  return apiFetch<GoogleTask>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks`,
    {
      method: 'POST',
      body: JSON.stringify({ title: title.trim(), notes: notes.trim() || undefined }),
    }
  );
}

export async function updateTaskStatus(
  taskListId: string,
  taskId: string,
  status: 'needsAction' | 'completed'
): Promise<GoogleTask> {
  return apiFetch<GoogleTask>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }
  );
}

export async function deleteTask(taskListId: string, taskId: string): Promise<void> {
  await apiFetch<void>(
    `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(taskId)}`,
    { method: 'DELETE' }
  );
}

// ============================================================================
// Google Chat API (v1)
// ============================================================================
export interface ChatSpace {
  name: string;
  displayName?: string;
  type?: string;
  spaceType?: string;
}

export interface ChatMessage {
  name: string;
  text?: string;
  createTime?: string;
  sender?: { displayName?: string; name?: string; type?: string };
}

export async function listChatSpaces(): Promise<ChatSpace[]> {
  const data = await apiFetch<{ spaces?: ChatSpace[] }>(
    'https://chat.googleapis.com/v1/spaces?pageSize=25'
  );
  return data.spaces ?? [];
}

export async function listChatMessages(spaceName: string): Promise<ChatMessage[]> {
  const data = await apiFetch<{ messages?: ChatMessage[] }>(
    `https://chat.googleapis.com/v1/${spaceName}/messages?pageSize=25&orderBy=createTime desc`
  );
  return data.messages ?? [];
}

export async function sendChatMessage(spaceName: string, text: string): Promise<ChatMessage> {
  return apiFetch<ChatMessage>(`https://chat.googleapis.com/v1/${spaceName}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: text.trim() }),
  });
}

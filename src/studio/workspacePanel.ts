import type { User } from 'firebase/auth';
import {
  archiveSnapshot,
  deleteBookmark,
  deleteSnapshot,
  listBookmarks,
  listSnapshots,
  saveBookmark,
  saveSnapshot,
  type StudioSnapshotDTO,
  type WorkspaceBookmarkDTO,
  type WorkspaceBookmarkKind,
} from '../integrations/cloudSync.ts';
import {
  clearAccessToken,
  googleSignIn,
  initAuth,
  logout,
} from '../integrations/firebase.ts';
import {
  appendSheetRow,
  CHAT_CONSOLE_URL,
  createDriveJsonFile,
  createTask,
  deleteDriveFile,
  deleteTask,
  getSpreadsheetMeta,
  listChatMessages,
  listChatSpaces,
  listDriveFiles,
  listTaskLists,
  listTasks,
  openGooglePicker,
  readSheetValues,
  sendChatMessage,
  updateTaskStatus,
  WorkspaceApiError,
  type ChatMessage,
  type ChatSpace,
  type DriveFile,
  type GoogleTask,
  type GoogleTaskList,
  type SpreadsheetMeta,
} from '../integrations/googleWorkspace.ts';
import type { StudioState } from '../types.ts';

type WorkspaceSubTab = 'drive' | 'sheets' | 'tasks' | 'chat' | 'cloud';

interface PendingConfirm {
  title: string;
  detail: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatShortDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
}

function shortMime(mime: string): string {
  if (mime.includes('spreadsheet')) return 'Sheet';
  if (mime.includes('document')) return 'Doc';
  if (mime.includes('presentation')) return 'Slides';
  if (mime.includes('folder')) return 'Folder';
  if (mime.includes('json')) return 'JSON';
  if (mime.includes('image/')) return 'Image';
  if (mime.includes('video/')) return 'Video';
  return 'File';
}

export class WorkspacePanel {
  private container: HTMLElement | null = null;
  private getState: () => StudioState;
  private notify: (msg: string) => void;
  private unsubscribeAuth?: () => void;

  private isCheckingAuth = true;
  private needsAuth = true;
  private isSigningIn = false;
  private user: User | null = null;
  private authNotice: string | null = null;

  private activeSubTab: WorkspaceSubTab = 'drive';
  private loading = false;
  private errorMsg: string | null = null;
  private chatAppMissing = false;
  private pendingConfirm: PendingConfirm | null = null;

  // Drive state
  private driveSearch = '';
  private driveFiles: DriveFile[] = [];

  // Sheets state
  private sheetFiles: DriveFile[] = [];
  private selectedSheetMeta: SpreadsheetMeta | null = null;
  private selectedTabTitle = '';
  private sheetRows: string[][] = [];
  private sheetAppendDraft = '';

  // Tasks state
  private taskLists: GoogleTaskList[] = [];
  private selectedTaskListId = '';
  private tasks: GoogleTask[] = [];
  private newTaskTitle = '';

  // Chat state
  private chatSpaces: ChatSpace[] = [];
  private selectedSpaceName = '';
  private chatMessages: ChatMessage[] = [];
  private chatDraft = '';

  // Cloud (Firestore) state
  private snapshots: StudioSnapshotDTO[] = [];
  private bookmarks: WorkspaceBookmarkDTO[] = [];
  private snapTitle = '';
  private snapNote = '';

  constructor(getState: () => StudioState, notify: (msg: string) => void) {
    this.getState = getState;
    this.notify = notify;
    this.unsubscribeAuth = initAuth(
      (signedInUser) => {
        this.user = signedInUser;
        this.needsAuth = false;
        this.isCheckingAuth = false;
        this.authNotice = null;
        this.render();
      },
      () => {
        this.user = null;
        this.needsAuth = true;
        this.isCheckingAuth = false;
        this.render();
      }
    );
  }

  mount(target: HTMLElement): void {
    this.container = target;
    this.render();
    if (!this.needsAuth) {
      void this.loadActiveTab();
    }
  }

  dispose(): void {
    this.unsubscribeAuth?.();
  }

  private handleError(error: unknown): void {
    if (error instanceof WorkspaceApiError) {
      if (error.isAuthError) {
        clearAccessToken();
        this.needsAuth = true;
        this.authNotice = 'Session expired. Please sign in with Google again.';
        this.errorMsg = null;
        this.render();
        return;
      }
      this.chatAppMissing = error.isChatAppMissing;
      this.errorMsg = error.message;
    } else {
      this.chatAppMissing = false;
      this.errorMsg = error instanceof Error ? error.message : String(error);
    }
    this.render();
  }

  private async handleSignIn(): Promise<void> {
    this.isSigningIn = true;
    this.authNotice = null;
    this.errorMsg = null;
    this.render();
    try {
      const { user } = await googleSignIn();
      this.user = user;
      this.needsAuth = false;
      this.isCheckingAuth = false;
      this.notify(`Connected as ${user.email || user.displayName || 'Google user'}`);
      await this.loadActiveTab();
    } catch {
      this.authNotice = 'Sign-in was cancelled or blocked. Please allow pop-ups and try again.';
    } finally {
      this.isSigningIn = false;
      this.render();
    }
  }

  private async handleSignOut(): Promise<void> {
    await logout();
    this.user = null;
    this.needsAuth = true;
    this.driveFiles = [];
    this.sheetFiles = [];
    this.selectedSheetMeta = null;
    this.sheetRows = [];
    this.taskLists = [];
    this.tasks = [];
    this.chatSpaces = [];
    this.chatMessages = [];
    this.snapshots = [];
    this.bookmarks = [];
    this.errorMsg = null;
    this.chatAppMissing = false;
    this.notify('Disconnected Google Workspace.');
    this.render();
  }

  private async loadActiveTab(): Promise<void> {
    if (this.needsAuth) return;
    this.loading = true;
    this.errorMsg = null;
    this.chatAppMissing = false;
    this.render();
    try {
      if (this.activeSubTab === 'drive') {
        this.driveFiles = await listDriveFiles(this.driveSearch);
      } else if (this.activeSubTab === 'sheets') {
        this.sheetFiles = await listDriveFiles('', 'application/vnd.google-apps.spreadsheet');
        if (this.selectedSheetMeta) {
          if (!this.selectedTabTitle && this.selectedSheetMeta.sheets.length) {
            this.selectedTabTitle = this.selectedSheetMeta.sheets[0].title;
          }
          if (this.selectedTabTitle) {
            this.sheetRows = await readSheetValues(
              this.selectedSheetMeta.spreadsheetId,
              this.selectedTabTitle
            );
          }
        }
      } else if (this.activeSubTab === 'tasks') {
        this.taskLists = await listTaskLists();
        if (!this.selectedTaskListId && this.taskLists.length) {
          this.selectedTaskListId = this.taskLists[0].id;
        }
        this.tasks = this.selectedTaskListId ? await listTasks(this.selectedTaskListId) : [];
      } else if (this.activeSubTab === 'chat') {
        this.chatSpaces = await listChatSpaces();
        if (!this.selectedSpaceName && this.chatSpaces.length) {
          this.selectedSpaceName = this.chatSpaces[0].name;
        }
        this.chatMessages = this.selectedSpaceName
          ? await listChatMessages(this.selectedSpaceName)
          : [];
      } else if (this.activeSubTab === 'cloud') {
        const [snaps, bms] = await Promise.all([listSnapshots(), listBookmarks()]);
        this.snapshots = snaps;
        this.bookmarks = bms;
      }
    } catch (error) {
      this.handleError(error);
      return;
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async pinBookmark(
    kind: WorkspaceBookmarkKind,
    externalId: string,
    title: string,
    mimeType: string
  ): Promise<void> {
    try {
      await saveBookmark(kind, externalId, title, mimeType, this.getState().workspace.domain);
      this.notify(`Pinned "${title}" to Firestore.`);
    } catch (error) {
      this.handleError(error);
    }
  }

  private requestConfirm(confirm: PendingConfirm): void {
    this.pendingConfirm = confirm;
    this.render();
  }

  private render(): void {
    if (!this.container) return;

    if (this.isCheckingAuth) {
      this.container.innerHTML = `
        <div class="ws-panel ws-centered">
          <div class="ws-muted">Checking Google account session…</div>
        </div>
      `;
      return;
    }

    if (this.needsAuth) {
      this.container.innerHTML = `
        <div class="ws-panel ws-connect">
          <div class="ws-connect-card">
            <h3 class="ws-connect-title">Connect Google Workspace</h3>
            <p class="ws-connect-desc">
              Sign in with Google to browse <strong>Drive</strong>, open <strong>Picker</strong>,
              read and append <strong>Sheets</strong>, manage <strong>Tasks</strong>, message in
              <strong>Chat</strong>, and sync secret-free Studio snapshots to <strong>Cloud Firestore</strong>.
            </p>
            ${this.authNotice ? `<div class="ws-alert ws-alert-warn">${esc(this.authNotice)}</div>` : ''}
            <button id="ws-btn-signin" class="gsi-material-button" type="button" ${this.isSigningIn ? 'disabled' : ''}>
              <div class="gsi-material-button-state"></div>
              <div class="gsi-material-button-content-wrapper">
                <div class="gsi-material-button-icon">
                  <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
                    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"></path>
                    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"></path>
                    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"></path>
                    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"></path>
                    <path fill="none" d="M0 0h48v48H0z"></path>
                  </svg>
                </div>
                <span class="gsi-material-button-contents">${this.isSigningIn ? 'Signing in…' : 'Sign in with Google'}</span>
              </div>
            </button>
            <p class="ws-connect-note">
              Tokens stay in memory only and clear on sign-out. Destructive actions always ask for confirmation.
            </p>
          </div>
        </div>
      `;
      this.container.querySelector('#ws-btn-signin')?.addEventListener('click', () => {
        void this.handleSignIn();
      });
      return;
    }

    this.container.innerHTML = `
      <div class="ws-panel">
        <div class="ws-user-bar">
          <div class="ws-user-meta">
            <span class="ws-user-email">${esc(this.user?.email || this.user?.displayName || 'Connected')}</span>
          </div>
          <div class="ws-user-actions">
            <button type="button" id="ws-btn-refresh" class="btn btn-sm">Refresh</button>
            <button type="button" id="ws-btn-signout" class="btn btn-sm">Sign out</button>
          </div>
        </div>

        <div class="ws-subtabs">
          <button type="button" class="ws-stab ${this.activeSubTab === 'drive' ? 'active' : ''}" data-wst="drive">Drive</button>
          <button type="button" class="ws-stab ${this.activeSubTab === 'sheets' ? 'active' : ''}" data-wst="sheets">Sheets</button>
          <button type="button" class="ws-stab ${this.activeSubTab === 'tasks' ? 'active' : ''}" data-wst="tasks">Tasks</button>
          <button type="button" class="ws-stab ${this.activeSubTab === 'chat' ? 'active' : ''}" data-wst="chat">Chat</button>
          <button type="button" class="ws-stab ${this.activeSubTab === 'cloud' ? 'active' : ''}" data-wst="cloud">Cloud</button>
        </div>

        ${this.renderErrorBanner()}

        <div class="ws-body">
          ${this.loading ? `<div class="ws-skeleton">Loading live data…</div>` : this.renderSubTabBody()}
        </div>

        ${this.pendingConfirm ? this.renderConfirmOverlay(this.pendingConfirm) : ''}
      </div>
    `;

    this.bindAuthenticatedEvents();
  }

  private renderErrorBanner(): string {
    if (!this.errorMsg) return '';
    if (this.chatAppMissing) {
      return `
        <div class="ws-alert ws-alert-warn">
          <div><strong>Google Chat setup required:</strong> ${esc(this.errorMsg)}</div>
          <div class="ws-alert-sub">
            Google Chat requires a Business or Enterprise Workspace account and a configured Chat app in Google Cloud Console:
            <a href="${CHAT_CONSOLE_URL}" target="_blank" rel="noopener noreferrer">Open Chat API Configuration</a>.
          </div>
        </div>
      `;
    }
    return `
      <div class="ws-alert ws-alert-err">
        <span>${esc(this.errorMsg)}</span>
        <button type="button" id="ws-btn-retry" class="btn btn-sm">Retry</button>
      </div>
    `;
  }

  private renderSubTabBody(): string {
    switch (this.activeSubTab) {
      case 'drive':
        return this.renderDrive();
      case 'sheets':
        return this.renderSheets();
      case 'tasks':
        return this.renderTasks();
      case 'chat':
        return this.renderChat();
      case 'cloud':
        return this.renderCloud();
    }
  }

  private renderDrive(): string {
    const itemsHtml = this.driveFiles.length
      ? this.driveFiles
          .map(
            (f) => `
            <div class="ws-row">
              <div class="ws-row-main">
                <div class="ws-row-title">${esc(f.name)}</div>
                <div class="ws-row-meta">${esc(shortMime(f.mimeType))}${f.modifiedTime ? ` · ${esc(formatShortDate(f.modifiedTime))}` : ''}</div>
              </div>
              <div class="ws-row-actions">
                <button type="button" class="btn btn-sm" data-pin-drive="${esc(f.id)}">Pin</button>
                <button type="button" class="btn btn-sm btn-danger" data-del-drive="${esc(f.id)}">Del</button>
              </div>
            </div>
          `
          )
          .join('')
      : `<div class="ws-empty">No files found in Google Drive.</div>`;

    return `
      <div class="ws-toolbar">
        <input id="ws-drive-search" class="input ws-flex-1" type="search" placeholder="Search Drive files…" value="${esc(this.driveSearch)}" />
        <button type="button" id="ws-drive-find" class="btn btn-sm">Find</button>
      </div>
      <div class="ws-toolbar">
        <button type="button" id="ws-btn-picker" class="btn btn-sm btn-primary">Open Picker</button>
        <button type="button" id="ws-btn-save-drive" class="btn btn-sm">Save Studio JSON</button>
      </div>
      <div class="ws-list">${itemsHtml}</div>
    `;
  }

  private renderSheets(): string {
    const options = this.sheetFiles
      .map(
        (f) =>
          `<option value="${esc(f.id)}" ${this.selectedSheetMeta?.spreadsheetId === f.id ? 'selected' : ''}>${esc(f.name)}</option>`
      )
      .join('');

    const tabOptions = this.selectedSheetMeta
      ? this.selectedSheetMeta.sheets
          .map(
            (s) =>
              `<option value="${esc(s.title)}" ${this.selectedTabTitle === s.title ? 'selected' : ''}>${esc(s.title)}</option>`
          )
          .join('')
      : '';

    let tableHtml = `<div class="ws-empty">Choose or pick a Google Sheet to load tabs and values.</div>`;
    if (this.selectedSheetMeta) {
      if (this.sheetRows.length) {
        tableHtml = `
          <div class="ws-table-wrap">
            <table class="ws-table">
              ${this.sheetRows
                .map(
                  (row, ri) =>
                    `<tr>${row.map((cell) => (ri === 0 ? `<th>${esc(cell)}</th>` : `<td>${esc(cell)}</td>`)).join('')}</tr>`
                )
                .join('')}
            </table>
          </div>
        `;
      } else {
        tableHtml = `<div class="ws-empty">Tab "${esc(this.selectedTabTitle)}" has no values in A1:H25.</div>`;
      }
    }

    return `
      <div class="ws-toolbar">
        <button type="button" id="ws-btn-pick-sheet" class="btn btn-sm btn-primary">Pick Sheet</button>
        <select id="ws-sel-sheet" class="select ws-flex-1">
          <option value="">Select spreadsheet…</option>
          ${options}
        </select>
      </div>
      ${
        this.selectedSheetMeta
          ? `
        <div class="ws-toolbar">
          <select id="ws-sel-tab" class="select ws-flex-1">${tabOptions}</select>
          <button type="button" id="ws-btn-pin-sheet" class="btn btn-sm">Pin</button>
        </div>
        <div class="ws-toolbar">
          <input id="ws-sheet-append" class="input ws-flex-1" type="text" placeholder="val1, val2, val3" value="${esc(this.sheetAppendDraft)}" />
          <button type="button" id="ws-btn-append-row" class="btn btn-sm">Append Row</button>
        </div>
      `
          : ''
      }
      ${tableHtml}
    `;
  }

  private renderTasks(): string {
    const listOpts = this.taskLists
      .map(
        (l) =>
          `<option value="${esc(l.id)}" ${this.selectedTaskListId === l.id ? 'selected' : ''}>${esc(l.title)}</option>`
      )
      .join('');

    const rows = this.tasks.length
      ? this.tasks
          .map(
            (t) => `
            <div class="ws-row">
              <div class="ws-row-main">
                <div class="ws-row-title ${t.status === 'completed' ? 'ws-done' : ''}">${esc(t.title)}</div>
                <div class="ws-row-meta">${t.status === 'completed' ? 'Completed' : 'Needs action'}${t.due ? ` · Due ${esc(t.due.slice(0, 10))}` : ''}</div>
              </div>
              <div class="ws-row-actions">
                <button type="button" class="btn btn-sm" data-toggle-task="${esc(t.id)}">${t.status === 'completed' ? 'Reopen' : 'Done'}</button>
                <button type="button" class="btn btn-sm btn-danger" data-del-task="${esc(t.id)}">Del</button>
              </div>
            </div>
          `
          )
          .join('')
      : `<div class="ws-empty">No tasks in this list yet.</div>`;

    return `
      <div class="ws-toolbar">
        <select id="ws-sel-tasklist" class="select ws-flex-1">
          ${listOpts || '<option value="">No task lists</option>'}
        </select>
      </div>
      <div class="ws-toolbar">
        <input id="ws-task-title" class="input ws-flex-1" type="text" placeholder="New task title…" value="${esc(this.newTaskTitle)}" />
        <button type="button" id="ws-btn-add-task" class="btn btn-sm btn-primary">Add</button>
      </div>
      <div class="ws-list">${rows}</div>
    `;
  }

  private renderChat(): string {
    const spaceOpts = this.chatSpaces
      .map(
        (s) =>
          `<option value="${esc(s.name)}" ${this.selectedSpaceName === s.name ? 'selected' : ''}>${esc(s.displayName || s.name)}</option>`
      )
      .join('');

    const msgs = this.chatMessages.length
      ? this.chatMessages
          .map(
            (m) => `
            <div class="ws-row">
              <div class="ws-row-main">
                <div class="ws-row-meta">${esc(m.sender?.displayName || 'Member')}${m.createTime ? ` · ${esc(formatShortDate(m.createTime))}` : ''}</div>
                <div class="ws-row-title">${esc(m.text || '(attachment or empty message)')}</div>
              </div>
            </div>
          `
          )
          .join('')
      : `<div class="ws-empty">No Chat messages loaded. Business/Enterprise Workspace & configured Chat app required.</div>`;

    return `
      <div class="ws-toolbar">
        <select id="ws-sel-space" class="select ws-flex-1">
          ${spaceOpts || '<option value="">No spaces</option>'}
        </select>
      </div>
      <div class="ws-toolbar">
        <input id="ws-chat-text" class="input ws-flex-1" type="text" placeholder="Message to selected space…" value="${esc(this.chatDraft)}" />
        <button type="button" id="ws-btn-send-chat" class="btn btn-sm btn-primary">Send</button>
      </div>
      <div class="ws-list">${msgs}</div>
    `;
  }

  private renderCloud(): string {
    const snapRows = this.snapshots.length
      ? this.snapshots
          .map(
            (s) => `
            <div class="ws-row">
              <div class="ws-row-main">
                <div class="ws-row-title">${esc(s.title)} <span class="ws-tag">${esc(s.domain)}</span> ${s.status === 'archived' ? '<span class="ws-tag">archived</span>' : ''}</div>
                <div class="ws-row-meta">${esc(s.cameraSummary)} · ${s.clipCount} clip(s)</div>
                ${s.note ? `<div class="ws-row-meta">${esc(s.note)}</div>` : ''}
              </div>
              <div class="ws-row-actions">
                ${s.status === 'active' ? `<button type="button" class="btn btn-sm" data-arch-snap="${esc(s.id)}">Archive</button>` : ''}
                <button type="button" class="btn btn-sm btn-danger" data-del-snap="${esc(s.id)}">Del</button>
              </div>
            </div>
          `
          )
          .join('')
      : `<div class="ws-empty">No Firestore snapshots saved yet.</div>`;

    const bmRows = this.bookmarks.length
      ? this.bookmarks
          .map(
            (b) => `
            <div class="ws-row">
              <div class="ws-row-main">
                <div class="ws-row-title">${esc(b.title)} <span class="ws-tag">${esc(b.kind)}</span></div>
                <div class="ws-row-meta">${esc(b.externalId)}</div>
              </div>
              <div class="ws-row-actions">
                <button type="button" class="btn btn-sm btn-danger" data-del-bm="${esc(b.id)}">Del</button>
              </div>
            </div>
          `
          )
          .join('')
      : `<div class="ws-empty">No pinned Workspace bookmarks yet.</div>`;

    return `
      <div class="ws-section-title">Save Studio Snapshot (Firestore)</div>
      <div class="ws-toolbar">
        <input id="ws-snap-title" class="input ws-flex-1" type="text" maxlength="120" placeholder="Snapshot title…" value="${esc(this.snapTitle)}" />
      </div>
      <div class="ws-toolbar">
        <input id="ws-snap-note" class="input ws-flex-1" type="text" maxlength="500" placeholder="Optional note…" value="${esc(this.snapNote)}" />
        <button type="button" id="ws-btn-save-snap" class="btn btn-sm btn-primary">Save</button>
      </div>
      <div class="ws-section-title">Saved Snapshots (${this.snapshots.length})</div>
      <div class="ws-list">${snapRows}</div>
      <div class="ws-section-title">Pinned Workspace Items (${this.bookmarks.length})</div>
      <div class="ws-list">${bmRows}</div>
    `;
  }

  private renderConfirmOverlay(c: PendingConfirm): string {
    return `
      <div class="ws-confirm-backdrop">
        <div class="ws-confirm-card">
          <h4>${esc(c.title)}</h4>
          <p>${esc(c.detail)}</p>
          <div class="ws-confirm-actions">
            <button type="button" id="ws-confirm-cancel" class="btn btn-sm">Cancel</button>
            <button type="button" id="ws-confirm-ok" class="btn btn-sm ${c.danger ? 'btn-danger' : 'btn-primary'}">${esc(c.confirmLabel)}</button>
          </div>
        </div>
      </div>
    `;
  }

  private bindAuthenticatedEvents(): void {
    const root = this.container;
    if (!root) return;

    root.querySelector('#ws-btn-signout')?.addEventListener('click', () => {
      void this.handleSignOut();
    });
    root.querySelector('#ws-btn-refresh')?.addEventListener('click', () => {
      void this.loadActiveTab();
    });
    root.querySelector('#ws-btn-retry')?.addEventListener('click', () => {
      void this.loadActiveTab();
    });

    root.querySelectorAll<HTMLButtonElement>('[data-wst]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.wst as WorkspaceSubTab;
        if (next && next !== this.activeSubTab) {
          this.activeSubTab = next;
          void this.loadActiveTab();
        }
      });
    });

    // Confirmation modal buttons
    root.querySelector('#ws-confirm-cancel')?.addEventListener('click', () => {
      this.pendingConfirm = null;
      this.render();
    });
    root.querySelector('#ws-confirm-ok')?.addEventListener('click', () => {
      const action = this.pendingConfirm;
      this.pendingConfirm = null;
      this.render();
      if (action) {
        void action.onConfirm().catch((err) => this.handleError(err));
      }
    });

    // Drive events
    const driveInput = root.querySelector<HTMLInputElement>('#ws-drive-search');
    driveInput?.addEventListener('input', () => {
      this.driveSearch = driveInput.value;
    });
    root.querySelector('#ws-drive-find')?.addEventListener('click', () => {
      void this.loadActiveTab();
    });
    root.querySelector('#ws-btn-picker')?.addEventListener('click', () => {
      void openGooglePicker('docs')
        .then((picked) => {
          if (picked) {
            this.driveFiles = [picked, ...this.driveFiles.filter((f) => f.id !== picked.id)];
            this.notify(`Picked "${picked.name}"`);
            this.render();
          }
        })
        .catch((err) => this.handleError(err));
    });
    root.querySelector('#ws-btn-save-drive')?.addEventListener('click', () => {
      const st = this.getState();
      const fileName = `chatcli-${st.workspace.domain}-${new Date().toISOString().slice(0, 10)}.json`;
      this.requestConfirm({
        title: 'Upload Studio snapshot to Google Drive?',
        detail: `Create "${fileName}" containing non-secret workspace state.`,
        confirmLabel: 'Upload',
        onConfirm: async () => {
          await createDriveJsonFile(fileName, {
            project: st.project,
            domain: st.workspace.domain,
            camera: st.camera,
            clipCount: st.timeline.clips.length,
            exportedAt: new Date().toISOString(),
          });
          this.notify(`Uploaded ${fileName} to Drive.`);
          await this.loadActiveTab();
        },
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-pin-drive]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const f = this.driveFiles.find((x) => x.id === btn.dataset.pinDrive);
        if (f) void this.pinBookmark('drive', f.id, f.name, f.mimeType);
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-del-drive]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const f = this.driveFiles.find((x) => x.id === btn.dataset.delDrive);
        if (!f) return;
        this.requestConfirm({
          title: 'Delete file from Google Drive?',
          detail: `Permanently delete "${f.name}"? This cannot be undone.`,
          confirmLabel: 'Delete',
          danger: true,
          onConfirm: async () => {
            await deleteDriveFile(f.id);
            this.notify(`Deleted "${f.name}".`);
            await this.loadActiveTab();
          },
        });
      });
    });

    // Sheets events
    root.querySelector('#ws-btn-pick-sheet')?.addEventListener('click', () => {
      void openGooglePicker('spreadsheets')
        .then(async (picked) => {
          if (!picked) return;
          this.selectedSheetMeta = await getSpreadsheetMeta(picked.id);
          this.selectedTabTitle = this.selectedSheetMeta.sheets[0]?.title || '';
          this.sheetRows = this.selectedTabTitle
            ? await readSheetValues(picked.id, this.selectedTabTitle)
            : [];
          this.render();
        })
        .catch((err) => this.handleError(err));
    });
    root.querySelector<HTMLSelectElement>('#ws-sel-sheet')?.addEventListener('change', (e) => {
      const id = (e.target as HTMLSelectElement).value;
      if (!id) {
        this.selectedSheetMeta = null;
        this.selectedTabTitle = '';
        this.sheetRows = [];
        this.render();
        return;
      }
      this.loading = true;
      this.render();
      void getSpreadsheetMeta(id)
        .then(async (meta) => {
          this.selectedSheetMeta = meta;
          this.selectedTabTitle = meta.sheets[0]?.title || '';
          this.sheetRows = this.selectedTabTitle ? await readSheetValues(id, this.selectedTabTitle) : [];
          this.loading = false;
          this.render();
        })
        .catch((err) => {
          this.loading = false;
          this.handleError(err);
        });
    });
    root.querySelector<HTMLSelectElement>('#ws-sel-tab')?.addEventListener('change', (e) => {
      const title = (e.target as HTMLSelectElement).value;
      if (!this.selectedSheetMeta || !title) return;
      this.selectedTabTitle = title;
      this.loading = true;
      this.render();
      void readSheetValues(this.selectedSheetMeta.spreadsheetId, title)
        .then((rows) => {
          this.sheetRows = rows;
          this.loading = false;
          this.render();
        })
        .catch((err) => {
          this.loading = false;
          this.handleError(err);
        });
    });
    root.querySelector('#ws-btn-pin-sheet')?.addEventListener('click', () => {
      if (this.selectedSheetMeta) {
        void this.pinBookmark(
          'sheet',
          this.selectedSheetMeta.spreadsheetId,
          this.selectedSheetMeta.title,
          'application/vnd.google-apps.spreadsheet'
        );
      }
    });
    const appendInput = root.querySelector<HTMLInputElement>('#ws-sheet-append');
    appendInput?.addEventListener('input', () => {
      this.sheetAppendDraft = appendInput.value;
    });
    root.querySelector('#ws-btn-append-row')?.addEventListener('click', () => {
      if (!this.selectedSheetMeta || !this.selectedTabTitle) return;
      const values = this.sheetAppendDraft
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      if (!values.length) return;
      const meta = this.selectedSheetMeta;
      const tab = this.selectedTabTitle;
      this.requestConfirm({
        title: `Append row to "${meta.title}"?`,
        detail: `Add [${values.join(' | ')}] to tab "${tab}".`,
        confirmLabel: 'Append',
        onConfirm: async () => {
          await appendSheetRow(meta.spreadsheetId, tab, values);
          this.sheetAppendDraft = '';
          this.notify(`Appended row to ${tab}.`);
          await this.loadActiveTab();
        },
      });
    });

    // Tasks events
    root.querySelector<HTMLSelectElement>('#ws-sel-tasklist')?.addEventListener('change', (e) => {
      this.selectedTaskListId = (e.target as HTMLSelectElement).value;
      void this.loadActiveTab();
    });
    const taskInput = root.querySelector<HTMLInputElement>('#ws-task-title');
    taskInput?.addEventListener('input', () => {
      this.newTaskTitle = taskInput.value;
    });
    root.querySelector('#ws-btn-add-task')?.addEventListener('click', () => {
      const title = this.newTaskTitle.trim();
      if (!title || !this.selectedTaskListId) return;
      const listId = this.selectedTaskListId;
      this.requestConfirm({
        title: 'Create Google Task?',
        detail: `Add "${title}" to the selected task list.`,
        confirmLabel: 'Create',
        onConfirm: async () => {
          await createTask(listId, title);
          this.newTaskTitle = '';
          this.notify(`Created task "${title}".`);
          await this.loadActiveTab();
        },
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-toggle-task]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = this.tasks.find((x) => x.id === btn.dataset.toggleTask);
        if (!t || !this.selectedTaskListId) return;
        const nextStatus = t.status === 'completed' ? 'needsAction' : 'completed';
        const listId = this.selectedTaskListId;
        this.requestConfirm({
          title: `Mark task as ${nextStatus === 'completed' ? 'completed' : 'needs action'}?`,
          detail: `Update "${t.title}".`,
          confirmLabel: 'Update',
          onConfirm: async () => {
            await updateTaskStatus(listId, t.id, nextStatus);
            this.notify(`Updated "${t.title}".`);
            await this.loadActiveTab();
          },
        });
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-del-task]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = this.tasks.find((x) => x.id === btn.dataset.delTask);
        if (!t || !this.selectedTaskListId) return;
        const listId = this.selectedTaskListId;
        this.requestConfirm({
          title: 'Delete Google Task?',
          detail: `Permanently remove "${t.title}"?`,
          confirmLabel: 'Delete',
          danger: true,
          onConfirm: async () => {
            await deleteTask(listId, t.id);
            this.notify(`Deleted "${t.title}".`);
            await this.loadActiveTab();
          },
        });
      });
    });

    // Chat events
    root.querySelector<HTMLSelectElement>('#ws-sel-space')?.addEventListener('change', (e) => {
      this.selectedSpaceName = (e.target as HTMLSelectElement).value;
      void this.loadActiveTab();
    });
    const chatInput = root.querySelector<HTMLInputElement>('#ws-chat-text');
    chatInput?.addEventListener('input', () => {
      this.chatDraft = chatInput.value;
    });
    root.querySelector('#ws-btn-send-chat')?.addEventListener('click', () => {
      const text = this.chatDraft.trim();
      if (!text || !this.selectedSpaceName) return;
      const space = this.selectedSpaceName;
      this.requestConfirm({
        title: 'Send Google Chat message?',
        detail: `Post "${text}" to ${space}?`,
        confirmLabel: 'Send',
        onConfirm: async () => {
          await sendChatMessage(space, text);
          this.chatDraft = '';
          this.notify('Sent Chat message.');
          await this.loadActiveTab();
        },
      });
    });

    // Cloud (Firestore) events
    const snapTitleInput = root.querySelector<HTMLInputElement>('#ws-snap-title');
    snapTitleInput?.addEventListener('input', () => {
      this.snapTitle = snapTitleInput.value;
    });
    const snapNoteInput = root.querySelector<HTMLInputElement>('#ws-snap-note');
    snapNoteInput?.addEventListener('input', () => {
      this.snapNote = snapNoteInput.value;
    });
    root.querySelector('#ws-btn-save-snap')?.addEventListener('click', () => {
      void saveSnapshot(this.getState(), this.snapTitle, this.snapNote)
        .then(async (saved) => {
          this.snapTitle = '';
          this.snapNote = '';
          this.notify(`Saved "${saved.title}" to Firestore.`);
          await this.loadActiveTab();
        })
        .catch((err) => this.handleError(err));
    });
    root.querySelectorAll<HTMLButtonElement>('[data-arch-snap]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = this.snapshots.find((x) => x.id === btn.dataset.archSnap);
        if (!s) return;
        this.requestConfirm({
          title: 'Archive snapshot?',
          detail: `Archiving "${s.title}" locks it from future edits.`,
          confirmLabel: 'Archive',
          onConfirm: async () => {
            await archiveSnapshot(s.id);
            this.notify(`Archived "${s.title}".`);
            await this.loadActiveTab();
          },
        });
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-del-snap]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = this.snapshots.find((x) => x.id === btn.dataset.delSnap);
        if (!s) return;
        this.requestConfirm({
          title: 'Delete Firestore snapshot?',
          detail: `Remove "${s.title}" from Cloud Firestore?`,
          confirmLabel: 'Delete',
          danger: true,
          onConfirm: async () => {
            await deleteSnapshot(s.id);
            this.notify(`Deleted "${s.title}".`);
            await this.loadActiveTab();
          },
        });
      });
    });
    root.querySelectorAll<HTMLButtonElement>('[data-del-bm]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const b = this.bookmarks.find((x) => x.id === btn.dataset.delBm);
        if (!b) return;
        this.requestConfirm({
          title: 'Remove pinned item?',
          detail: `Unpin "${b.title}" from Firestore?`,
          confirmLabel: 'Remove',
          danger: true,
          onConfirm: async () => {
            await deleteBookmark(b.id);
            this.notify(`Removed "${b.title}".`);
            await this.loadActiveTab();
          },
        });
      });
    });
  }
}

/**
 * Board data service.
 *
 * Reads use `httpResource` so the board is reactive: changing the repo/search
 * signals re-issues the query automatically, and a browser-only polling timer
 * calls `reload()` so agents' changes show up without a manual refresh. Writes
 * go through `HttpClient` and then trigger a reload of the affected resources.
 */
import { Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { httpResource } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import type {
  Attachment,
  TaskEvent,
  Agent,
  Channel,
  MailMessage,
  MessageThread,
  Queue,
  Task,
  TaskStatus,
  UnreadCount,
} from './models';

/** How often (ms) the browser re-polls the board for other agents' changes. */
const POLL_INTERVAL_MS = 4000;

@Injectable({ providedIn: 'root' })
export class BoardService {
  private readonly http = inject(HttpClient);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  /** Active repo filter (`null` = all repos). */
  readonly repoFilter = signal<string | null>(null);
  /** Free-text search across title/body/tags. */
  readonly search = signal('');
  readonly archiveSearch = signal('');
  readonly errorMessage = signal<string | null>(null);
  readonly mutationPending = signal(false);

  /** Target filter (`null` = every target). */
  readonly targetFilter = signal<string | null>(null);

  /** Signed-in user; board actions are recorded under this name. */
  readonly me = httpResource<{ name: string; kind: string }>(() => `/api/me`);

  /** Targets in use, for the filter and the form's suggestions. */
  readonly targets = httpResource<string[]>(() => `/api/targets`, { defaultValue: [] });

  /** Query string derived from the current filters. */
  private readonly taskQuery = computed(() => {
    const params = new URLSearchParams();
    const target = this.targetFilter();
    if (target !== null) {
      params.set('target', target);
    }
    const repo = this.repoFilter();
    const q = this.search().trim();
    if (repo) {
      params.set('repo', repo);
    }
    if (q) {
      params.set('q', q);
    }
    const s = params.toString();
    return s ? `?${s}` : '';
  });

  /** All tasks matching the current filters. */
  readonly tasks = httpResource<Task[]>(() => `/api/tasks${this.taskQuery()}`, {
    defaultValue: [],
  });

  /** Every agent that has checked in with the board. */
  readonly agents = httpResource<Agent[]>(() => `/api/agents`, {
    defaultValue: [],
  });

  /** Mailbox filters, applied server-side so counts stay honest. */
  readonly messageSearch = signal('');
  readonly messageThread = signal<string | null>(null);
  readonly messageUnreadOnly = signal(false);

  readonly messages = httpResource<MailMessage[]>(
    () => {
      const params = new URLSearchParams({ limit: '200' });
      const q = this.messageSearch().trim();
      const thread = this.messageThread();
      if (q) params.set('q', q);
      if (thread) params.set('thread_id', thread);
      if (this.messageUnreadOnly()) params.set('unread', '1');
      return `/api/messages?${params.toString()}`;
    },
    { defaultValue: [] },
  );

  /** Pending message counts per recipient token, for the rail's unread badges. */
  readonly unreadCounts = httpResource<UnreadCount[]>(() => `/api/messages/unread-counts`, {
    defaultValue: [],
  });

  /** Conversation threads, for the thread filter. */
  readonly threads = httpResource<MessageThread[]>(() => `/api/messages/threads`, {
    defaultValue: [],
  });

  /** Unread count keyed by recipient token (agent id or `#channel`). */
  private readonly unreadByRecipient = computed(
    () => new Map(this.unreadCounts.value().map((row) => [row.recipient, row.unread])),
  );

  /** Pending messages addressed to one recipient token; `0` when all caught up. */
  unreadFor(recipient: string): number {
    return this.unreadByRecipient().get(recipient) ?? 0;
  }

  /** Total pending messages across every recipient. */
  readonly totalUnread = computed(() =>
    this.unreadCounts.value().reduce((sum, row) => sum + row.unread, 0),
  );

  /** Every group-chat channel with its membership. */
  readonly channels = httpResource<Channel[]>(() => `/api/channels`, {
    defaultValue: [],
  });

  readonly recentlyCompleted = httpResource<Task[]>(
    () => {
      const repo = this.repoFilter();
      return `/api/tasks/recently-completed?limit=8${repo ? `&repo=${encodeURIComponent(repo)}` : ''}`;
    },
    { defaultValue: [] },
  );

  readonly archive = httpResource<Task[]>(
    () => {
      const params = new URLSearchParams({ limit: '200' });
      const repo = this.repoFilter();
      const q = this.archiveSearch().trim();
      if (repo) params.set('repo', repo);
      if (q) params.set('q', q);
      return `/api/archive?${params.toString()}`;
    },
    { defaultValue: [] },
  );

  /** Distinct repo names, for the filter dropdown. */
  readonly repos = httpResource<string[]>(() => `/api/repos`, {
    defaultValue: [],
  });

  /** Lease queues (read-only in the web app). */
  readonly queues = httpResource<Queue[]>(() => `/api/queues`, { defaultValue: [] });

  /** Unassigned backlog ideas (`status = 'idea'`). */
  readonly ideas = httpResource<Task[]>(() => `/api/tasks?status=idea`, { defaultValue: [] });

  constructor() {
    if (this.isBrowser) {
      setInterval(() => this.reloadAll(), POLL_INTERVAL_MS);
    }
  }

  /** Force an immediate refresh of every resource. */
  reloadAll(): void {
    this.tasks.reload();
    this.agents.reload();
    this.recentlyCompleted.reload();
    this.archive.reload();
    this.repos.reload();
    this.messages.reload();
    this.channels.reload();
    this.unreadCounts.reload();
    this.threads.reload();
    this.targets.reload();
    this.queues.reload();
    this.ideas.reload();
  }

  /** Create a new task (or idea when `status: 'idea'`), then refresh. */
  async createTask(input: {
    repo: string;
    title: string;
    body: string;
    tags: string;
    priority: number;
    agent: string;
    target: string;
    due_date: string | null;
    status?: 'todo' | 'idea';
  }): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post('/api/tasks', input)));
  }

  /** Promote an idea to todo or hand off an active task to a new target. */
  async handoffTask(
    id: number,
    input: { target: string; agent: string; note?: string; result?: string; reopen?: boolean },
  ): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post(`/api/tasks/${id}/handoff`, input)));
  }

  /** Attempt to claim a task for `agent`. Resolves to `false` on conflict. */
  async claim(id: number, agent: string): Promise<boolean> {
    this.errorMessage.set(null);
    this.mutationPending.set(true);
    try {
      await firstValueFrom(this.http.post(`/api/tasks/${id}/claim`, { agent }));
      this.reloadAll();
      return true;
    } catch (error: unknown) {
      this.reloadAll();
      if (error instanceof HttpErrorResponse && error.status === 409) {
        this.errorMessage.set('That task was claimed by another agent.');
        return false;
      }
      this.errorMessage.set(this.messageFor(error));
      throw error;
    } finally {
      this.mutationPending.set(false);
    }
  }

  /** Release a claim back to the todo column. */
  async release(id: number, agent: string): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post(`/api/tasks/${id}/release`, { agent })));
  }

  /** Move a task to a new status. */
  async setStatus(id: number, status: TaskStatus, agent: string): Promise<void> {
    await this.runMutation(
      firstValueFrom(this.http.post(`/api/tasks/${id}/status`, { status, agent })),
    );
  }

  /** Write a task's result (text + links). */
  async setResult(id: number, result: string, links: string[]): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post(`/api/tasks/${id}/result`, { result, links })));
  }

  /** Change who a task is for and its due date. */
  async updateTask(id: number, patch: { target?: string; due_date?: string | null }): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.patch(`/api/tasks/${id}`, patch)));
  }

  async comment(id: number, message: string): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post(`/api/tasks/${id}/comment`, { message })));
  }

  history(id: number): Promise<TaskEvent[]> {
    return firstValueFrom(this.http.get<TaskEvent[]>(`/api/tasks/${id}/comments`));
  }

  attachments(id: number): Promise<Attachment[]> {
    return firstValueFrom(this.http.get<Attachment[]>(`/api/tasks/${id}/attachments`));
  }

  async upload(id: number, file: File): Promise<void> {
    await this.runMutation(
      firstValueFrom(
        this.http.post(`/api/tasks/${id}/attachments`, file, {
          params: { filename: file.name },
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
        }),
      ),
    );
  }

  async removeAttachment(id: number): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.delete(`/api/attachments/${id}`)));
  }

  async logout(): Promise<void> {
    await firstValueFrom(this.http.post('/auth/logout', {}));
  }

  /** Delete a task. */
  async remove(id: number): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.delete(`/api/tasks/${id}`)));
  }

  async sendMessage(from: string, to: string, message: string, thread?: string): Promise<void> {
    await this.runMutation(
      firstValueFrom(
        this.http.post('/api/messages', {
          from,
          to,
          message,
          thread_id: thread?.trim() || undefined,
        }),
      ),
    );
  }

  /** Acknowledge one message as `agent`, clearing it from that agent's inbox. */
  async acknowledgeMessage(id: number, agent: string): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post(`/api/messages/${id}/ack`, { agent })));
  }

  /** Create a group-chat channel, seeded with `members`, then refresh. */
  async createChannel(name: string, agent: string, members: string[]): Promise<Channel> {
    return this.runMutation(
      firstValueFrom(this.http.post<Channel>('/api/channels', { name, agent, members })),
    );
  }

  /** Add `agent` to a channel, then refresh. */
  async joinChannel(id: string, agent: string): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post(`/api/channels/${id}/join`, { agent })));
  }

  /** Remove `agent` from a channel, then refresh. */
  async leaveChannel(id: string, agent: string): Promise<void> {
    await this.runMutation(firstValueFrom(this.http.post(`/api/channels/${id}/leave`, { agent })));
  }

  private async runMutation<T>(request: Promise<T>): Promise<T> {
    this.errorMessage.set(null);
    this.mutationPending.set(true);
    try {
      const result = await request;
      this.reloadAll();
      return result;
    } catch (error: unknown) {
      this.errorMessage.set(this.messageFor(error));
      this.reloadAll();
      throw error;
    } finally {
      this.mutationPending.set(false);
    }
  }

  private messageFor(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      const body = error.error as { error?: unknown } | null;
      if (typeof body?.error === 'string') {
        return body.error;
      }
      if (error.status === 413) {
        return 'The file is too large.';
      }
      if (error.status === 0) {
        return 'The board server is unavailable.';
      }
    }
    return 'The action could not be completed.';
  }
}

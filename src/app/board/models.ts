/**
 * Frontend view models. These mirror the JSON shapes returned by the `/api`
 * endpoints (see `src/server/repo.ts`). Kept as a standalone file so both the
 * service and the components share one source of truth.
 */

/** Lifecycle states a task can be in, in board column order. */
export type TaskStatus =
  | 'idea'
  | 'todo'
  | 'claimed'
  | 'in_progress'
  | 'blocked'
  | 'done'
  | 'abandoned';

/** Known agent runtimes. */
export type AgentKind = 'claude' | 'codex' | 'other';

/** A unit of work on the board. */
export interface Task {
  id: number;
  repo: string;
  title: string;
  body: string;
  status: TaskStatus;
  claimed_by: string | null;
  claimed_at: number | null;
  tags: string;
  priority: number;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  /** Who the task is for ("orchestrator", "chatgpt", a person); '' = anyone. */
  target: string;
  result: string;
  result_links: string[];
  /** YYYY-MM-DD or null. */
  due_date: string | null;
}

/** A file attached to a task. */
export interface Attachment {
  id: number;
  task_id: number;
  filename: string;
  content_type: string;
  size: number;
  uploaded_by: string | null;
  created_at: number;
}

/** One entry of a task's history (comments, results, status changes, files). */
export interface TaskEvent {
  id: number;
  agent: string | null;
  kind: string;
  message: string;
  created_at: number;
}

/** An agent process that has checked in with the board. */
export interface Agent {
  id: string;
  kind: AgentKind;
  host: string | null;
  created_at: number;
  last_seen: number;
}

export interface MailMessage {
  id: number;
  sender: string;
  recipient: string;
  body: string;
  thread_id: string | null;
  created_at: number;
  acked_at: number | null;
  /**
   * True while the message still awaits acknowledgement — for a direct message
   * from its recipient, for a channel message from every member but the sender.
   */
  unread: boolean;
}

/** One conversation thread, summarised for the thread filter. */
export interface MessageThread {
  thread_id: string;
  messages: number;
  unread: number;
  last_at: number;
}

/** Pending message count for one recipient token (agent id or `#channel`). */
export interface UnreadCount {
  recipient: string;
  unread: number;
}

/** A group-chat channel. Messages sent to it fan out to every member's inbox. */
export interface Channel {
  id: string;
  name: string;
  created_by: string | null;
  created_at: number;
  members: string[];
}

/** Recipient prefix that marks a message as addressed to a channel. */
export const CHANNEL_PREFIX = '#';

/** The board columns, in display order, with human labels. */
export const COLUMNS: readonly { status: TaskStatus; label: string }[] = [
  { status: 'todo', label: 'To do' },
  { status: 'claimed', label: 'Claimed' },
  { status: 'in_progress', label: 'In progress' },
  { status: 'blocked', label: 'Blocked' },
];

/** An agent is considered "online" if it has checked in within this window. */
export const ONLINE_WINDOW_MS = 2 * 60 * 1000;

/** A queue's current holder (mirrors `QueueHolder` in src/server/queues.ts). */
export interface QueueHolder {
  agent: string;
  thread_id: string | null;
  note: string | null;
  since: number;
  lease_expires_at: number;
}

/** One FIFO waiter; `position` 1 is next in line. */
export interface QueueWaiter {
  agent: string;
  thread_id: string | null;
  note: string | null;
  position: number;
  joined_at: number;
}

/** A named lease queue (mirrors `Queue` in src/server/queues.ts). */
export interface Queue {
  name: string;
  lease_ms: number;
  created_by: string | null;
  created_at: number;
  holder: QueueHolder | null;
  waiters: QueueWaiter[];
}

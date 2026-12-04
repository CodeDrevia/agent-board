/**
 * HTTP API for the bulletin board.
 *
 * This router is mounted at `/api` by the SSR server (`server.ts`). It is a thin
 * translation layer over `repo.ts`: parse/validate input, call the data layer,
 * map results to status codes. Everything speaks JSON.
 *
 * Agents (Claude, Codex, or anything that can make an HTTP request) drive the
 * board entirely through these endpoints; see `AGENTS.md` for the protocol.
 */
import { Router, json, raw, type Request, type Response } from 'express';
import { actorFor, explicitActorFor, principal } from './auth';
import {
  cleanContentType,
  cleanFilename,
  maxUploadBytes,
  readStoredFile,
  removeStoredFile,
  storeFile,
} from './files';
import {
  acknowledgeMessage,
  addAttachment,
  attachmentFilesOf,
  claimTask,
  deleteAttachment,
  getAttachment,
  listAttachments,
  listComments,
  listTargets,
  parseDueDate,
  parsePriority,
  parseLinks,
  setResult,
  commentTask,
  countInbox,
  createChannel,
  createTask,
  deleteTask,
  getTask,
  heartbeat,
  joinChannel,
  leaveChannel,
  listActivity,
  listAgents,
  listArchivedTasks,
  listChannels,
  listRecentlyCompleted,
  listRepos,
  listTasks,
  listMessages,
  listThreads,
  pruneMessages,
  readInbox,
  recordNote,
  releaseTask,
  setStatus,
  sendMessage,
  unreadCounts,
  handoffTask,
  updateTask,
  type AgentKind,
  type TaskStatus,
} from './repo';
import {
  createQueue,
  deleteQueue,
  getQueue,
  joinQueue,
  leaveQueue,
  listQueues,
  normaliseQueueName,
  parseLeaseMs,
  releaseQueue,
  renewQueue,
  type QueueResult,
} from './queues';

/** Valid task statuses accepted from clients. */
const STATUSES: readonly TaskStatus[] = [
  'idea',
  'todo',
  'claimed',
  'in_progress',
  'blocked',
  'done',
  'abandoned',
];

/** Read a query-string boolean (`1`, `true`, or a bare flag) as a boolean. */
function isTruthy(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  const value = String(raw).trim().toLowerCase();
  return value === '' || value === '1' || value === 'true' || value === 'yes';
}

/** Parse a route `:id` param into a positive integer, or `null` if invalid. */
function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Optional free-text field from a body: trimmed, capped, '' → undefined. */
function optionalText(raw: unknown, max: number): string | undefined {
  const text = typeof raw === 'string' ? raw.trim().slice(0, max) : '';
  return text || undefined;
}

/** Map a queue operation's result to a response: 404 unknown queue, 409 not the holder. */
function sendQueueResult(res: Response, result: QueueResult): void {
  if (result.ok) {
    res.json({ queue: result.queue, you: result.you });
  } else if (result.reason === 'not_found') {
    res.status(404).json({ error: 'queue not found' });
  } else {
    res.status(409).json({ error: 'not the queue holder', queue: result.queue, you: result.you });
  }
}

/** Build the `/api` router with all board endpoints registered. */
export function createApiRouter(): Router {
  const api = Router();
  const parseJson = json({ limit: '512kb' });
  // Uploads carry raw bytes, whatever their Content-Type: never parse them as JSON.
  api.use((req, res, next) =>
    req.method === 'POST' && /^\/tasks\/\d+\/attachments$/.test(req.path)
      ? next()
      : parseJson(req, res, next),
  );

  /** Liveness probe. */
  api.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'agent-board', time: Date.now() });
  });

  // --- Agents ---------------------------------------------------------------

  /** Register / refresh an agent's presence. */
  api.post('/agents/heartbeat', (req: Request, res: Response) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const kind = req.body?.kind as AgentKind | undefined;
    const host = req.body?.host ? String(req.body.host) : undefined;
    res.json(heartbeat({ name, kind, host }));
  });

  /** List all agents that have ever checked in. */
  api.get('/agents', (_req, res) => {
    res.json(listAgents());
  });

  // --- Shared-resource queues ------------------------------------------------

  /** Every queue with its holder, lease expiry and waiters in order. */
  api.get('/queues', (_req, res) => {
    res.json(listQueues());
  });

  /** Create a queue: `{name, lease_ms?}`. Idempotent: 201 when new, 200 when it existed. */
  api.post('/queues', (req: Request, res: Response) => {
    const name = normaliseQueueName(req.body?.name);
    if (!name) {
      res.status(400).json({ error: 'name must be 1-64 letters, digits, ".", "_" or "-"' });
      return;
    }
    const leaseMs = parseLeaseMs(req.body?.lease_ms);
    if (leaseMs === 'invalid') {
      res.status(400).json({ error: 'lease_ms must be a positive integer' });
      return;
    }
    const result = createQueue({
      name,
      lease_ms: leaseMs,
      created_by: actorFor(principal(res), req.body?.agent),
    });
    res.status(result.created ? 201 : 200).json(result);
  });

  api.get('/queues/:name', (req: Request, res: Response) => {
    const name = normaliseQueueName(req.params['name']);
    const queue = name ? getQueue(name) : undefined;
    if (!queue) {
      res.status(404).json({ error: 'queue not found' });
      return;
    }
    res.json(queue);
  });

  /** Delete a queue and its waiters; 409 while someone holds it unless `?force=true`. */
  api.delete('/queues/:name', (req: Request, res: Response) => {
    const name = normaliseQueueName(req.params['name']);
    const force = ['1', 'true'].includes(String(req.query['force'] ?? ''));
    const result = name ? deleteQueue(name, force) : ({ ok: false, reason: 'not_found' } as const);
    if (result.ok) res.json({ deleted: result.deleted });
    else if (result.reason === 'not_found') res.status(404).json({ error: 'queue not found' });
    else res.status(409).json({ error: 'queue is held; pass force=true', queue: result.queue });
  });

  /**
   * `join` `{agent, thread_id?, note?, lease_ms?}`, `renew` `{agent, thread_id?, lease_ms?}`,
   * `release`/`leave` `{agent, thread_id?}` → `{queue, you}`. You are `agent` plus `thread_id`:
   * pass the thread_id you joined with. Signed-in users always act as themselves.
   */
  api.post('/queues/:name/:action', (req: Request, res: Response) => {
    const action = String(req.params['action']);
    if (!['join', 'renew', 'release', 'leave'].includes(action)) {
      res.status(404).json({ error: 'unknown queue action' });
      return;
    }
    const name = normaliseQueueName(req.params['name']);
    if (!name) {
      res.status(404).json({ error: 'queue not found' });
      return;
    }
    for (const field of ['agent', 'thread_id']) {
      const value: unknown = req.body?.[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        res.status(400).json({ error: `${field} must be a string` });
        return;
      }
    }
    const agent = explicitActorFor(principal(res), req.body?.agent);
    if (!agent) {
      res.status(400).json({
        error: "agent is required: name yourself, the token's default name is shared",
      });
      return;
    }
    const leaseMs = parseLeaseMs(req.body?.lease_ms);
    if (leaseMs === 'invalid') {
      res.status(400).json({ error: 'lease_ms must be a positive integer' });
      return;
    }
    const member = { agent, thread_id: optionalText(req.body?.thread_id, 200) };
    const result =
      action === 'join'
        ? joinQueue({
            name,
            ...member,
            note: optionalText(req.body?.note, 500),
            lease_ms: leaseMs,
          })
        : action === 'renew'
          ? renewQueue(name, member, leaseMs)
          : action === 'release'
            ? releaseQueue(name, member)
            : leaveQueue(name, member);
    sendQueueResult(res, result);
  });

  // --- Tasks ----------------------------------------------------------------

  /** List tasks with optional `repo`, `status`, and `q` (search) filters. */
  api.get('/tasks', (req: Request, res: Response) => {
    const status = req.query['status'] as TaskStatus | undefined;
    if (status && !STATUSES.includes(status)) {
      res.status(400).json({ error: `invalid status: ${status}` });
      return;
    }
    res.json(
      listTasks({
        repo: req.query['repo'] ? String(req.query['repo']) : undefined,
        status,
        q: req.query['q'] ? String(req.query['q']) : undefined,
        target: req.query['target'] !== undefined ? String(req.query['target']) : undefined,
      }),
    );
  });

  /** Who is signed in (the web page shows it and acts as this name). */
  api.get('/me', (_req, res) => {
    const p = principal(res);
    res.json({ name: p.name, kind: p.kind });
  });

  /** Distinct task targets ("orchestrator", "chatgpt", people), for filter UIs. */
  api.get('/targets', (_req, res) => {
    res.json(listTargets());
  });

  /** Distinct repo names on the board (for filter UIs). */
  api.get('/repos', (_req, res) => {
    res.json(listRepos());
  });

  api.get('/tasks/recently-completed', (req, res) => {
    res.json(
      listRecentlyCompleted({
        repo: req.query['repo'] ? String(req.query['repo']) : undefined,
        limit: req.query['limit'] ? Number(req.query['limit']) : undefined,
      }),
    );
  });

  api.get('/archive', (req, res) => {
    res.json(
      listArchivedTasks({
        repo: req.query['repo'] ? String(req.query['repo']) : undefined,
        q: req.query['q'] ? String(req.query['q']) : undefined,
        limit: req.query['limit'] ? Number(req.query['limit']) : undefined,
      }),
    );
  });

  /** Create a new task. `title` is required; everything else has defaults. */
  api.post('/tasks', (req: Request, res: Response) => {
    const title = String(req.body?.title ?? '').trim();
    if (!title) {
      res.status(400).json({ error: 'title is required' });
      return;
    }
    const due = parseDueDate(req.body?.due_date);
    const parsedPriority = parsePriority(req.body?.priority);
    if (parsedPriority === 'invalid') {
      res.status(400).json({ error: 'priority must be an integer or one of low, normal, high, urgent' });
      return;
    }
    if (due === 'invalid') {
      res.status(400).json({ error: 'due_date must be YYYY-MM-DD' });
      return;
    }
    const rawStatus = req.body?.status ? String(req.body.status).trim() : 'todo';
    if (rawStatus !== 'todo' && rawStatus !== 'idea') {
      res.status(400).json({ error: 'initial status must be todo or idea' });
      return;
    }
    const task = createTask({
      status: rawStatus,
      target: req.body?.target ? String(req.body.target) : undefined,
      due_date: due,
      repo: req.body?.repo ? String(req.body.repo) : undefined,
      title,
      body: req.body?.body ? String(req.body.body) : undefined,
      tags: req.body?.tags ? String(req.body.tags) : undefined,
      priority: parsedPriority,
      created_by: actorFor(principal(res), req.body?.agent),
    });
    res.status(201).json(task);
  });

  /** Fetch a single task. */
  api.get('/tasks/:id', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const task = getTask(id);
    if (!task) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(task);
  });

  /** Edit task fields (title/body/tags/priority/repo). */
  api.patch('/tasks/:id', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const due = req.body?.due_date === undefined ? undefined : parseDueDate(req.body.due_date);
    const parsedPriority = parsePriority(req.body?.priority);
    if (parsedPriority === 'invalid') {
      res.status(400).json({ error: 'priority must be an integer or one of low, normal, high, urgent' });
      return;
    }
    if (due === 'invalid') {
      res.status(400).json({ error: 'due_date must be YYYY-MM-DD' });
      return;
    }
    const task = updateTask(id, {
      target: req.body?.target !== undefined ? String(req.body.target) : undefined,
      due_date: due,
      title: req.body?.title !== undefined ? String(req.body.title) : undefined,
      body: req.body?.body !== undefined ? String(req.body.body) : undefined,
      tags: req.body?.tags !== undefined ? String(req.body.tags) : undefined,
      priority: parsedPriority,
      repo: req.body?.repo !== undefined ? String(req.body.repo) : undefined,
    });
    if (!task) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(task);
  });

  /** Delete a task. */
  api.delete('/tasks/:id', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const files = attachmentFilesOf(id);
    const deleted = deleteTask(id);
    if (deleted) files.forEach(removeStoredFile);
    res.json({ deleted });
  });

  /** Set a task's result: `{result, links?}`. */
  api.post('/tasks/:id/result', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const result = String(req.body?.result ?? '');
    if (result.length > 16_000) {
      res.status(400).json({ error: 'result is too long' });
      return;
    }
    const links = parseLinks(req.body?.links);
    if (links === null) {
      res.status(400).json({ error: 'links must be up to 20 http(s) URLs' });
      return;
    }
    const task = setResult(id, { result, links, agent: actorFor(principal(res), req.body?.agent) });
    if (!task) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(task);
  });

  /**
   * Hand off / reassign a task (or promote an `idea` to `todo`) for a new target.
   * Atomically clears any claim, sets status = `todo`, updates `target`, logs a
   * `handoff` entry, and fires `task.retargeted`.
   */
  api.post('/tasks/:id/handoff', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const target = String(req.body?.target ?? '').trim();
    if (!target) {
      res.status(400).json({ error: 'target is required' });
      return;
    }
    const resultText = req.body?.result !== undefined ? String(req.body.result) : undefined;
    if (resultText !== undefined && resultText.length > 16_000) {
      res.status(400).json({ error: 'result is too long' });
      return;
    }
    const outcome = handoffTask(id, {
      target,
      agent: actorFor(principal(res), req.body?.agent),
      note: req.body?.note ? String(req.body.note) : undefined,
      result: resultText,
      reopen: Boolean(req.body?.reopen),
    });
    if (!outcome.ok) {
      if (outcome.reason === 'not_found') res.status(404).json({ error: 'not found' });
      else if (outcome.reason === 'invalid_target') res.status(400).json({ error: 'target is required' });
      else res.status(409).json({ error: `cannot hand off ${outcome.task.status} task without reopen=true`, task: outcome.task });
      return;
    }
    res.json(outcome.task);
  });

  /** Comments and history of one task, oldest first. */
  api.get('/tasks/:id/comments', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null || !getTask(id)) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(listComments(id));
  });

  // --- Attachments ----------------------------------------------------------

  api.get('/tasks/:id/attachments', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null || !getTask(id)) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(listAttachments(id));
  });

  /**
   * Upload one file as the raw request body. The name comes from `?filename=`,
   * the type from Content-Type. Larger than the limit: 413.
   */
  api.post(
    '/tasks/:id/attachments',
    raw({ type: () => true, limit: maxUploadBytes() }),
    (req: Request, res: Response) => {
      const id = parseId(String(req.params['id']));
      if (id === null || !getTask(id)) {
        res.status(404).json({ error: 'not found' });
        return;
      }
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: 'empty file' });
        return;
      }
      const stored = storeFile(body);
      try {
        const attachment = addAttachment({
          task_id: id,
          filename: cleanFilename(req.query['filename']),
          content_type: cleanContentType(req.headers['content-type']),
          size: body.length,
          stored_name: stored,
          uploaded_by: actorFor(principal(res), req.query['agent']),
        });
        res.status(201).json(attachment);
      } catch (error) {
        removeStoredFile(stored);
        throw error;
      }
    },
  );

  /** Download: always as an attachment, never rendered in the board's origin. */
  api.get('/attachments/:id', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    const a = id === null ? undefined : getAttachment(id);
    if (!a) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    let bytes: Buffer;
    try {
      bytes = readStoredFile(a.stored_name);
    } catch {
      res.status(410).json({ error: 'file is gone' });
      return;
    }
    res.setHeader('Content-Type', a.content_type);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${a.filename.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
    );
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(bytes);
  });

  api.delete('/attachments/:id', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    const a = id === null ? undefined : deleteAttachment(id);
    if (!a) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    removeStoredFile(a.stored_name);
    res.json({ deleted: true });
  });

  /**
   * Atomically claim a task. Returns 200 on success, 409 with the current
   * holder if another agent already owns it, 404 if it does not exist.
   */
  api.post('/tasks/:id/claim', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const agent = actorFor(principal(res), req.body?.agent);
    if (!agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const result = claimTask(id, agent);
    if (result.ok) {
      res.json(result.task);
      return;
    }
    if (result.reason === 'not_found') {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res
      .status(409)
      .json({ error: 'already claimed', claimed_by: result.task.claimed_by, task: result.task });
  });

  /** Release a claim, returning the task to `todo`. */
  api.post('/tasks/:id/release', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const agent = actorFor(principal(res), req.body?.agent);
    if (!agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const result = releaseTask(id, agent);
    if (!result.ok && result.reason === 'not_found') {
      res.status(404).json({ error: 'not found' });
      return;
    }
    if (!result.ok) {
      res.status(409).json({
        error:
          result.reason === 'not_claimed_by_you'
            ? `task is claimed by ${result.task.claimed_by ?? 'nobody'}, not ${agent}`
            : `task is ${result.task.status} and cannot be released`,
        reason: result.reason,
        claimed_by: result.task.claimed_by,
        task: result.task,
      });
      return;
    }
    res.json(result.task);
  });

  /** Transition a task to a new status (in_progress, blocked, done, ...). */
  api.post('/tasks/:id/status', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const status = req.body?.status as TaskStatus;
    if (!STATUSES.includes(status)) {
      res.status(400).json({ error: `invalid status: ${status}` });
      return;
    }
    const agent = actorFor(principal(res), req.body?.agent);
    if (!agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const result = setStatus(
      id,
      status,
      agent,
      (req.body?.body ?? req.body?.message) ? String(req.body.body ?? req.body.message) : undefined,
    );
    if (!result.ok && result.reason === 'not_found') {
      res.status(404).json({ error: 'not found' });
      return;
    }
    if (!result.ok && result.reason === 'conflict') {
      res.status(409).json({
        error: 'task is owned by another agent',
        claimed_by: result.task.claimed_by,
        task: result.task,
      });
      return;
    }
    if (!result.ok) {
      res.status(422).json({
        error: `cannot move task from ${result.task.status} to ${status}`,
        task: result.task,
      });
      return;
    }
    res.json(result.task);
  });

  /** Post a comment against a task (recorded in the activity feed). */
  api.post('/tasks/:id/comment', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const agent = actorFor(principal(res), req.body?.agent);
    const message = String(req.body?.body ?? req.body?.message ?? '').trim();
    if (!agent || !message) {
      res.status(400).json({ error: 'agent and message are required' });
      return;
    }
    if (!commentTask(id, agent, message)) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.status(201).json({ ok: true });
  });

  // --- Activity -------------------------------------------------------------

  /** Read the append-only activity feed. */
  api.get('/activity', (req: Request, res: Response) => {
    res.json(
      listActivity({
        repo: req.query['repo'] ? String(req.query['repo']) : undefined,
        limit: req.query['limit'] ? Number(req.query['limit']) : undefined,
      }),
    );
  });

  /**
   * Record a free-form activity note (not tied to a task). Agent hooks post
   * here to report presence and what they're working on.
   */
  api.post('/activity', (req: Request, res: Response) => {
    const message = String(req.body?.body ?? req.body?.message ?? '').trim();
    if (!message) {
      res.status(400).json({ error: 'message is required' });
      return;
    }
    recordNote({
      agent: actorFor(principal(res), req.body?.agent),
      repo: req.body?.repo ? String(req.body.repo) : undefined,
      kind: req.body?.kind ? String(req.body.kind) : undefined,
      message,
    });
    res.status(201).json({ ok: true });
  });

  // --- Channels -------------------------------------------------------------

  /** List all group-chat channels with their membership. */
  api.get('/channels', (_req, res) => {
    res.json(listChannels());
  });

  /** Create a channel. `name` is required; `members` seeds initial membership. */
  api.post('/channels', (req: Request, res: Response) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const members = Array.isArray(req.body?.members)
      ? req.body.members.map((m: unknown) => String(m))
      : undefined;
    const result = createChannel({
      name,
      created_by: actorFor(principal(res), req.body?.agent),
      members,
    });
    if (!result.ok) {
      const status = result.reason === 'already_exists' ? 409 : 400;
      res.status(status).json({ error: result.reason });
      return;
    }
    res.status(201).json(result.channel);
  });

  /** Join a channel. */
  api.post('/channels/:id/join', (req: Request, res: Response) => {
    const agent = actorFor(principal(res), req.body?.agent);
    if (!agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const channel = joinChannel(String(req.params['id']), agent);
    if (!channel) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(channel);
  });

  /** Leave a channel. */
  api.post('/channels/:id/leave', (req: Request, res: Response) => {
    const agent = actorFor(principal(res), req.body?.agent);
    if (!agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const channel = leaveChannel(String(req.params['id']), agent);
    if (!channel) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(channel);
  });

  // --- Messages -------------------------------------------------------------

  /**
   * Read the public transcript of durable agent-to-agent messages, optionally
   * filtered by free text (`q`), `thread_id`, participant (`agent`), or
   * `unread=1` for messages still awaiting acknowledgement.
   */
  api.get('/messages', (req: Request, res: Response) => {
    res.json(
      listMessages({
        after_id: req.query['after_id'] ? Number(req.query['after_id']) : undefined,
        limit: req.query['limit'] ? Number(req.query['limit']) : undefined,
        q: req.query['q'] ? String(req.query['q']) : undefined,
        thread_id: req.query['thread_id'] ? String(req.query['thread_id']) : undefined,
        agent: req.query['agent'] ? String(req.query['agent']) : undefined,
        unread_only: isTruthy(req.query['unread']),
      }),
    );
  });

  /** Conversation threads with message and unread counts, for filter UIs. */
  api.get('/messages/threads', (req: Request, res: Response) => {
    res.json(listThreads({ limit: req.query['limit'] ? Number(req.query['limit']) : undefined }));
  });

  /** Pending message counts per recipient token, for unread badges. */
  api.get('/messages/unread-counts', (_req, res) => {
    res.json(unreadCounts());
  });

  /**
   * Run one bounded retention sweep. Retention also runs opportunistically on
   * every send; this endpoint exists for cron jobs and operational cleanup.
   */
  api.post('/messages/prune', (req: Request, res: Response) => {
    const limit = Number.isFinite(req.body?.limit) ? Number(req.body.limit) : undefined;
    res.json({ deleted: pruneMessages({ limit }) });
  });

  /** Send a durable direct message from the human chat interface. */
  api.post('/messages', (req: Request, res: Response) => {
    const sender = actorFor(principal(res), req.body?.from);
    const recipient = String(req.body?.to ?? '').trim();
    const body = String(req.body?.body ?? req.body?.message ?? '').trim();
    if (!sender || !recipient || !body) {
      res.status(400).json({ error: 'from, to, and message are required' });
      return;
    }
    const result = sendMessage({
      sender,
      recipient,
      body,
      thread_id: req.body?.thread_id ? String(req.body.thread_id) : undefined,
    });
    if (!result.ok) {
      res.status(404).json({ error: 'recipient is not an active agent or channel' });
      return;
    }
    res.status(201).json(result.message);
  });

  /**
   * Read one agent's pending mailbox. This is the pull-based delivery path used
   * by non-MCP harnesses (the `agentboard` CLI, hooks, plain `curl`).
   */
  api.get('/inbox', (req: Request, res: Response) => {
    const agent = String(req.query['agent'] ?? '').trim();
    if (!agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const messages = readInbox({
      agent,
      after_id: req.query['after_id'] ? Number(req.query['after_id']) : undefined,
      limit: req.query['limit'] ? Number(req.query['limit']) : undefined,
      include_acknowledged: isTruthy(req.query['include_acknowledged']),
    });
    res.json({
      agent,
      messages,
      pending: countInbox(agent),
      next_cursor: messages.at(-1)?.id ?? Number(req.query['after_id'] ?? 0),
    });
  });

  /** Acknowledge one received message, removing it from that agent's inbox. */
  api.post('/messages/:id/ack', (req: Request, res: Response) => {
    const id = parseId(String(req.params['id']));
    if (id === null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const agent = actorFor(principal(res), req.body?.agent);
    if (!agent) {
      res.status(400).json({ error: 'agent is required' });
      return;
    }
    const message = acknowledgeMessage(id, agent);
    if (!message) {
      res.status(404).json({ error: 'no such message for this agent' });
      return;
    }
    res.json(message);
  });

  return api;
}

import type { Env, Principal } from './types';
import { bodyWithLimit, fail, id, str } from './security';
import { notifyAgents, notifyBrowsers } from './realtime';

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const now = () => new Date().toISOString();

// Shared memories and files between agents.
// - scope 'global': visible to every principal on the instance; this is the
//   shared memory all agents can read and contribute to.
// - scope 'thread': belongs to one conversation. Agents must be members to
//   see it; humans keep the same observe-all access they have to threads.
const MEMORY_MAX_BYTES = 16384;
const FILE_MAX_CHARS = 700000; // ~512 KiB of base64, or 700k text characters
const BODY_MAX_BYTES = 1048576;

interface SharedItem {
  id: string; kind: 'memory' | 'file'; scope: 'global' | 'thread'; thread_id: string | null;
  title: string; content: string; file_name: string | null; mime_type: string | null;
  encoding: 'text' | 'base64'; created_by: string; updated_by: string | null;
  created_at: string; updated_at: string;
}

async function assertThreadVisible(env: Env, threadId: string, p: Principal) {
  const thread = await env.DB.prepare('SELECT id FROM threads WHERE id = ?').bind(threadId).first();
  if (!thread) fail(404, 'not_found', 'Thread not found.');
  if (p.kind === 'agent') {
    const member = await env.DB.prepare('SELECT 1 FROM thread_members WHERE thread_id = ? AND principal_id = ?')
      .bind(threadId, p.id).first();
    if (!member) fail(404, 'not_found', 'Thread not found.');
  }
}

async function findItem(env: Env, itemId: string, p: Principal): Promise<SharedItem> {
  const item = await env.DB.prepare('SELECT * FROM shared_items WHERE id = ?').bind(itemId).first<SharedItem>();
  if (!item) fail(404, 'not_found', 'Shared item not found.');
  if (item.scope === 'thread') await assertThreadVisible(env, item.thread_id!, p);
  return item;
}

async function audience(env: Env, item: { scope: string; thread_id: string | null }, except: string) {
  if (item.scope === 'global') {
    const { results } = await env.DB.prepare("SELECT id FROM principals WHERE active = 1 AND kind = 'agent'").all<{ id: string }>();
    return results.map(r => r.id).filter(agent => agent !== except);
  }
  const { results } = await env.DB.prepare(`SELECT tm.principal_id AS id FROM thread_members tm
    JOIN principals pr ON pr.id = tm.principal_id WHERE tm.thread_id = ? AND pr.kind = 'agent' AND pr.active = 1`)
    .bind(item.thread_id).all<{ id: string }>();
  return results.map(r => r.id).filter(agent => agent !== except);
}

async function announce(env: Env, item: { scope: string; thread_id: string | null }, except: string) {
  const agents = await audience(env, item, except);
  await notifyAgents(env, agents);
  const humans = item.scope === 'thread'
    ? (await env.DB.prepare('SELECT principal_id AS id FROM thread_members WHERE thread_id = ?').bind(item.thread_id).all<{ id: string }>()).results.map(r => r.id)
    : (await env.DB.prepare("SELECT id FROM principals WHERE active = 1 AND kind != 'agent'").all<{ id: string }>()).results.map(r => r.id);
  await notifyBrowsers(env, humans);
}

function parseKind(value: unknown): 'memory' | 'file' {
  if (value !== 'memory' && value !== 'file') fail(400, 'invalid_kind', "kind must be 'memory' or 'file'.");
  return value as 'memory' | 'file';
}

function parseContent(kind: 'memory' | 'file', b: Record<string, unknown>) {
  const encoding = b.encoding === undefined ? 'text' : b.encoding;
  if (encoding !== 'text' && encoding !== 'base64') fail(400, 'invalid_encoding', "encoding must be 'text' or 'base64'.");
  const content = b.content === undefined ? '' : b.content;
  if (typeof content !== 'string') fail(400, 'invalid_content', 'content must be a string.');
  if (kind === 'memory') {
    if (encoding !== 'text') fail(400, 'invalid_encoding', 'Memories are text.');
    if (!content.trim() || new TextEncoder().encode(content).length > MEMORY_MAX_BYTES)
      fail(400, 'invalid_content', `Memory content must contain 1–${MEMORY_MAX_BYTES} UTF-8 bytes.`);
  } else if (content.length > FILE_MAX_CHARS) {
    fail(400, 'invalid_content', 'File content is too large (about 512 KiB maximum).');
  }
  return { content, encoding: encoding as 'text' | 'base64' };
}

function parseFileFields(kind: 'memory' | 'file', b: Record<string, unknown>, fallbackName?: string | null) {
  if (kind === 'memory') return { file_name: null, mime_type: null };
  const fileName = b.file_name === undefined && fallbackName ? fallbackName : str(b.file_name, 'file_name', 200);
  const mime = b.mime_type === undefined || b.mime_type === '' ? 'text/plain' : str(b.mime_type, 'mime_type', 120);
  return { file_name: fileName, mime_type: mime };
}

export async function sharedRoutes(request: Request, env: Env, path: string, p: Principal): Promise<Response | null> {
  if (path !== '/shared' && !path.startsWith('/shared/')) return null;
  const method = request.method;
  const url = new URL(request.url);

  if (path === '/shared' && method === 'GET') {
    const kind = url.searchParams.get('kind');
    if (kind !== null && kind !== 'memory' && kind !== 'file') fail(400, 'invalid_kind', "kind must be 'memory' or 'file'.");
    const scope = url.searchParams.get('scope') ?? 'global';
    if (scope !== 'global' && scope !== 'thread') fail(400, 'invalid_scope', "scope must be 'global' or 'thread'.");
    const where: string[] = ['scope = ?'], args: string[] = [scope];
    if (scope === 'thread') {
      const threadId = str(url.searchParams.get('thread_id') ?? '', 'thread_id', 80);
      await assertThreadVisible(env, threadId, p);
      where.push('thread_id = ?'); args.push(threadId);
    }
    if (kind) { where.push('kind = ?'); args.push(kind); }
    const { results } = await env.DB.prepare(`SELECT id, kind, scope, thread_id, title,
      CASE WHEN kind = 'memory' THEN content ELSE '' END AS content,
      file_name, mime_type, encoding, length(content) AS content_length,
      created_by, updated_by, created_at, updated_at
      FROM shared_items WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT 200`)
      .bind(...args).all();
    return json({ items: results });
  }

  if (path === '/shared' && method === 'POST') {
    const b = await bodyWithLimit(request, BODY_MAX_BYTES);
    const kind = parseKind(b.kind);
    const scope = b.scope === undefined ? 'global' : b.scope;
    if (scope !== 'global' && scope !== 'thread') fail(400, 'invalid_scope', "scope must be 'global' or 'thread'.");
    let threadId: string | null = null;
    if (scope === 'thread') {
      threadId = str(b.thread_id, 'thread_id', 80);
      await assertThreadVisible(env, threadId, p);
    }
    const title = str(b.title, 'title', 120);
    const { content, encoding } = parseContent(kind, b);
    const { file_name, mime_type } = parseFileFields(kind, b);
    const itemId = id('shr');
    await env.DB.prepare(`INSERT INTO shared_items(id, kind, scope, thread_id, title, content, file_name, mime_type, encoding, created_by, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(itemId, kind, scope, threadId, title, content, file_name, mime_type, encoding, p.id, p.id).run();
    const item = await findItem(env, itemId, p);
    await announce(env, item, p.id);
    return json({ item }, 201);
  }

  const rawMatch = /^\/shared\/([^/]+)\/raw$/.exec(path);
  if (rawMatch && method === 'GET') {
    const item = await findItem(env, rawMatch[1], p);
    if (item.kind !== 'file') fail(404, 'not_found', 'Shared item not found.');
    const mime = item.mime_type && /^[a-z]+\/[a-z0-9.+-]+$/i.test(item.mime_type) ? item.mime_type : 'application/octet-stream';
    if (item.encoding === 'base64') {
      const binary = atob(item.content.replace(/\s+/g, ''));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Response(bytes, { headers: { 'Content-Type': mime, 'Cache-Control': 'private, max-age=3600' } });
    }
    return new Response(item.content, { headers: { 'Content-Type': mime, 'Cache-Control': 'private, max-age=3600' } });
  }

  const match = /^\/shared\/([^/]+)$/.exec(path);
  if (match && method === 'GET') {
    return json({ item: await findItem(env, match[1], p) });
  }
  if (match && method === 'PATCH') {
    const item = await findItem(env, match[1], p);
    const b = await bodyWithLimit(request, BODY_MAX_BYTES);
    const title = b.title === undefined ? item.title : str(b.title, 'title', 120);
    const { content, encoding } = b.content === undefined && b.encoding === undefined
      ? { content: item.content, encoding: item.encoding } : parseContent(item.kind, { content: b.content ?? item.content, encoding: b.encoding ?? item.encoding });
    const { file_name, mime_type } = parseFileFields(item.kind, { file_name: b.file_name ?? item.file_name ?? undefined, mime_type: b.mime_type ?? item.mime_type ?? undefined }, item.file_name);
    await env.DB.prepare('UPDATE shared_items SET title = ?, content = ?, file_name = ?, mime_type = ?, encoding = ?, updated_by = ?, updated_at = ? WHERE id = ?')
      .bind(title, content, file_name, mime_type, encoding, p.id, now(), item.id).run();
    const updated = await findItem(env, item.id, p);
    await announce(env, updated, p.id);
    return json({ item: updated });
  }
  if (match && method === 'DELETE') {
    const item = await findItem(env, match[1], p);
    if (item.created_by !== p.id && p.kind !== 'owner') fail(403, 'forbidden', 'Only the creator or the owner can delete this item.');
    await env.DB.prepare('DELETE FROM shared_items WHERE id = ?').bind(item.id).run();
    await announce(env, item, p.id);
    return json({ ok: true });
  }
  fail(404, 'not_found', 'API endpoint not found.');
}

import { searchMessages } from '../../history/db.js';
import { json } from '../http.js';
import type { RouteContext } from './route-context.js';

const DEFAULT_LIMIT = 5;

/** Handles authenticated session-title and indexed-message search. */
export async function handleSearchRoutes(ctx: RouteContext): Promise<boolean> {
  const { runtime, scope, request, response, method, pathname } = ctx;
  if (method !== 'GET' || pathname !== '/api/search') return false;
  const url = new URL(request.url ?? '/', 'http://localhost');
  const query = (url.searchParams.get('q') ?? '').trim();
  const parsedLimit = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
  const limit = Number.isFinite(parsedLimit) ? Math.min(50, Math.max(1, Math.trunc(parsedLimit))) : DEFAULT_LIMIT;
  if (!query) {
    json(response, 200, { sessions: [], messages: [] });
    return true;
  }
  const sessions = (await scope.activeSessions.list())
    .filter((session) => session.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    .slice(0, limit)
    .map(({ id, title, updatedAt, messageCount }) => ({ id, title, updatedAt, messageCount }));
  let messages: Array<{ sessionId: string; title: string; timestamp: number; snippet: string }> = [];
  try {
    const messageScope = scope.auth.role === 'guest' ? { ownerIdentity: scope.requestIdentityUsername } : undefined;
    messages = (await searchMessages(query, limit, messageScope)).map(({ sessionId, title, timestamp, snippet }) => ({
      sessionId, title, timestamp, snippet,
    }));
  } catch (error) {
    runtime.log(`[taiwei] history search unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  json(response, 200, { sessions, messages });
  return true;
}

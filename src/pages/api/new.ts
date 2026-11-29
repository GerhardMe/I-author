import type { APIRoute } from 'astro';
import { createEntry } from '../../lib/works.ts';
import { commit } from '../../lib/git.ts';
import { flushAll } from '../../lib/autosave.ts';
import { json, publicError } from '../../lib/http.ts';

export const POST: APIRoute = async (ctx) => {
  const body = (await ctx.request.json().catch(() => null)) as
    | { kind?: string; parent?: string; name?: string }
    | null;
  try {
    const kind = body?.kind;
    if ((kind !== 'folder' && kind !== 'file') || typeof body?.name !== 'string') {
      throw new Error('bad request');
    }
    // the pending burst commits first, so the mutation stays ONE commit
    await flushAll();
    const { path, renumbered } = createEntry(kind, body?.parent ?? '', body.name);
    await commit(`+ ${path}`);
    return json(ctx, { path, renumbered });
  } catch (e) {
    return json(ctx, { error: publicError(e) }, 400);
  }
};
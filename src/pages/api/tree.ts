import type { APIRoute } from 'astro';
import { listWorks } from '../../lib/works.ts';
import { json, publicError } from '../../lib/http.ts';

export const GET: APIRoute = async (ctx) => {
  try {
    return json(ctx, { works: listWorks() });
  } catch (e) {
    return json(ctx, { error: publicError(e) }, 500);
  }
};
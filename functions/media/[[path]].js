/* Serves uploaded videos and thumbnails from the R2 bucket bound as MEDIA.
   Supports range requests so videos can seek and stream on iPhone/Android. */
export async function onRequestGet({ request, env, params }) {
  if (!env.MEDIA) return new Response('Not found', { status: 404 });
  const key = [].concat(params.path || []).join('/');
  if (!/^(videos|posters)\/[a-z0-9-]+\.[a-z0-9]{1,5}$/.test(key)) return new Response('Not found', { status: 404 });

  const rangeHeader = request.headers.get('range');
  const obj = await env.MEDIA.get(key, { range: rangeHeader ? request.headers : undefined, onlyIf: request.headers });
  if (obj === null) return new Response('Not found', { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('etag', obj.httpEtag);
  headers.set('accept-ranges', 'bytes');
  if (!headers.has('cache-control')) headers.set('cache-control', 'public, max-age=31536000, immutable');
  headers.set('x-content-type-options', 'nosniff');

  if (!('body' in obj) || !obj.body) return new Response(null, { status: 304, headers });

  if (rangeHeader && obj.range) {
    const size = obj.size;
    let start, end;
    if ('suffix' in obj.range) { start = Math.max(0, size - obj.range.suffix); end = size - 1; }
    else { start = obj.range.offset || 0; end = obj.range.length !== undefined ? start + obj.range.length - 1 : size - 1; }
    headers.set('content-range', `bytes ${start}-${end}/${size}`);
    headers.set('content-length', String(end - start + 1));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('content-length', String(obj.size));
  return new Response(obj.body, { status: 200, headers });
}

export async function onRequestHead(ctx) {
  const r = await onRequestGet(ctx);
  return new Response(null, { status: r.status, headers: r.headers });
}

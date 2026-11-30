import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ??= 'http://localhost';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test';

test('la respuesta pública es estable por comentario, varía entre comentarios y menciona al autor', async () => {
  const { publicReplyFor } = await import('./zernio-comments.service');
  assert.equal(publicReplyFor('c1', 'ana'), publicReplyFor('c1', 'ana'));
  const distintas = new Set(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'].map((id) => publicReplyFor(id, null)));
  assert.ok(distintas.size > 1, 'rota entre varias frases');
  assert.match(publicReplyFor('c1', '@ana'), /@ana/);
  assert.doesNotMatch(publicReplyFor('c1', '@ana'), /@@/);
  assert.doesNotMatch(publicReplyFor('c1', null), /\{u\}|@/);
});

test('no procesa comentarios propios ni respuestas dentro de un hilo (no toca la base)', async () => {
  const { zernioCommentsService } = await import('./zernio-comments.service');
  const log = { child: () => log, info() {}, warn() {}, error() {} } as never;
  const base = {
    event: 'comment.received',
    account: { accountId: 'acc', platform: 'instagram' },
  };
  // Si llegara a la base fallaría (no hay Supabase): que resuelva sin error prueba que cortó antes.
  await zernioCommentsService.process(
    { ...base, comment: { id: 'c1', platform: 'instagram', platformPostId: 'p', text: 'hola', author: { isOwnAccount: true } } },
    log,
  );
  await zernioCommentsService.process(
    { ...base, comment: { id: 'c2', platform: 'instagram', platformPostId: 'p', text: 'gracias', isReply: true, parentCommentId: 'c0' } },
    log,
  );
  await zernioCommentsService.process(
    { ...base, comment: { id: 'c3', platform: 'twitter', platformPostId: 'p', text: 'hola' } },
    log,
  );
});

test('TikTok: recorta en la última palabra que entra, con "…"', async () => {
  const { fitComment, TIKTOK_COMMENT_MAX } = await import('./zernio-comments.service');
  assert.equal(fitComment('  ¡Hola!  Gracias por comentar  '), '¡Hola! Gracias por comentar');
  const long = 'Hola, sí, tenemos envíos a todo el país y el pedido llega en 3 a 5 días hábiles; si querés te paso el detalle de los costos por mensaje directo así lo vemos juntos 🙌';
  const out = fitComment(long);
  assert.ok(out.length <= TIKTOK_COMMENT_MAX, String(out.length));
  assert.ok(out.endsWith('…'));
  assert.ok(long.startsWith(out.slice(0, -1)), 'no corta a mitad de palabra');
  assert.doesNotMatch(out, /[,;:]…$/);
});

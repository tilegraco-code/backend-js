import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrivateMessage,
  buildPublicReply,
  matchesKeyword,
  pickRule,
  postKey,
  type CommentRule,
} from './zernio-comment-rules.shape';

test('palabra clave: completa, sin mayúsculas ni tildes, en cualquier parte', () => {
  for (const c of ['TIEMPO', 'tiempo', 'Tiempo!!', 'quiero TIEMPO 🙌', 'tiémpo por favor', '@amiga mirá, tiempo']) {
    assert.ok(matchesKeyword(c, 'TIEMPO'), c);
  }
  for (const c of ['pasatiempo', 'tiempos', '¿cuánto tiempoo?', 'tiem po']) {
    assert.ok(!matchesKeyword(c, 'TIEMPO'), c);
  }
  assert.ok(matchesKeyword('Hola! quiero info porfa', 'quiero info'));
  assert.ok(!matchesKeyword('quiero más info', 'quiero info'));
  assert.ok(!matchesKeyword('lo que sea', '   '));
});

test('mismo post de Instagram con distintos formatos de link', () => {
  const a = postKey('https://www.instagram.com/reel/C9xYz_12/?igsh=abc');
  assert.equal(a, 'ig:C9xYz_12');
  assert.equal(postKey('https://instagram.com/p/C9xYz_12/'), a);
  assert.equal(postKey('https://www.instagram.com/reels/C9xYz_12'), a);
  assert.notEqual(postKey('https://www.instagram.com/p/OTRO/'), a);
  assert.equal(postKey('https://www.facebook.com/tilegra/posts/123/?ref=x'), postKey('https://m.facebook.com/tilegra/posts/123'));
  assert.equal(postKey('no es un link'), null);
  assert.equal(postKey(null), null);
});

const rule = (over: Partial<CommentRule>): CommentRule => ({
  id: 1,
  keyword: 'TIEMPO',
  private_message: 'Acá tenés la guía',
  public_reply: null,
  post_url: null,
  file_name: null,
  file_token: null,
  enabled: true,
  ...over,
});

test('elige la regla: palabra + publicación; si no coincide, null (responde el Buddy)', () => {
  const reel = 'https://www.instagram.com/reel/AAA/';
  const rules = [
    rule({ id: 1, keyword: 'TIEMPO', post_url: reel }),
    rule({ id: 2, keyword: 'TIEMPO' }),
    rule({ id: 3, keyword: 'PRECIO', enabled: false }),
  ];
  assert.equal(pickRule(rules, { text: 'tiempo!', permalink: 'https://instagram.com/p/AAA' })?.id, 1);
  assert.equal(pickRule(rules, { text: 'tiempo!', permalink: 'https://instagram.com/p/BBB' })?.id, 2);
  assert.equal(pickRule(rules, { text: 'tiempo!', permalink: null })?.id, 2);
  assert.equal(pickRule(rules, { text: 'precio?', permalink: null }), null, 'regla apagada');
  assert.equal(pickRule(rules, { text: '¿hacen envíos?', permalink: null }), null);
});

test('mensaje privado con link al archivo y pública con {usuario}', () => {
  const r = rule({ file_name: 'Guía.pdf', file_token: 'tok123' });
  assert.equal(buildPrivateMessage(r, 'https://app.tilegra.com/'), 'Acá tenés la guía\n\n📎 Guía.pdf: https://app.tilegra.com/f/tok123');
  assert.equal(buildPrivateMessage(r, null), 'Acá tenés la guía');
  assert.equal(buildPublicReply('¡Listo {usuario}, te lo mandamos! 🎁', 'ana'), '¡Listo @ana, te lo mandamos! 🎁');
  assert.equal(buildPublicReply('¡Listo {usuario}!', null), '¡Listo!');
});

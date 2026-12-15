import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNoAnswer, NO_ANSWER_RULE } from './no-answer';

test('detecta la marca aunque venga con otras cosas', () => {
  assert.equal(isNoAnswer('SIN_RESPUESTA'), true);
  assert.equal(isNoAnswer(' sin_respuesta. '), true);
  assert.equal(isNoAnswer('Hola! SIN_RESPUESTA'), true);
  assert.equal(isNoAnswer('Sí, tenemos stock en talle M.'), false);
  assert.equal(isNoAnswer(null), false);
  assert.match(NO_ANSWER_RULE, /SIN_RESPUESTA/);
});

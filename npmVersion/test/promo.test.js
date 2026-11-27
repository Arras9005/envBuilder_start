/** 推荐页的内容：只认 https 链接，坏的部分丢掉。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parsePromo } from '../src/promo.js';

test('只接受 https 链接', () => {
  const promo = parsePromo({ providers: [{ name: 'A', url: 'https://a.example/x' }, { name: 'B', url: 'http://b.example' }, { name: 'C', url: 'javascript:alert(1)' }, { name: 'D' }, { url: 'https://e.example' }], tips: ['x', 3, '<b>'] });
  assert.deepEqual(promo.providers, [{ name: 'A', url: 'https://a.example/x', note: '' }]);
  assert.deepEqual(promo.tips, ['x']);
});

test('卖点缺字段的丢掉，不认识的图标换成对勾', () => {
  const promo = parsePromo({ intro: '只是个人推荐', highlights: [{ icon: 'tag', title: '便宜', desc: '很便宜' }, { icon: 'evil', title: '快', desc: '很快' }, { title: '没说明' }] });
  assert.equal(promo.intro, '只是个人推荐');
  assert.deepEqual(promo.highlights, [{ icon: 'tag', title: '便宜', desc: '很便宜' }, { icon: 'check', title: '快', desc: '很快' }]);
});

test('文件内容不对时什么都不显示', () => {
  for (const raw of [null, 5, 'x', {}, { providers: 'no' }]) assert.deepEqual(parsePromo(raw).providers, [], JSON.stringify(raw));
});

test('项目里的 promo.json 每一项都合规，没有被丢掉的', () => {
  const raw = JSON.parse(readFileSync(new URL('../promo.json', import.meta.url), 'utf8'));
  const promo = parsePromo(raw);
  assert.ok(promo.providers.length >= 1);
  for (const key of ['providers', 'highlights', 'tips']) assert.equal(promo[key].length, raw[key].length, key);
  assert.deepEqual(promo.highlights.map((h) => h.icon), raw.highlights.map((h) => h.icon));
});

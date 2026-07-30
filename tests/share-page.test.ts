import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { canonicalShareUrl, copyShareLink } from '../public/share-utils.js';

test('分享页复制操作只复制规范分享地址，并在剪贴板失败时安全回退', async () => {
  const locationLike = {
    origin: 'https://imgbed.example',
    pathname: '/share/share-token',
  };
  const expected = 'https://imgbed.example/share/share-token';
  assert.equal(canonicalShareUrl(locationLike), expected);
  assert.doesNotMatch(expected, /\/api\/public\/shares\/|\/i\//);

  let clipboardValue = '';
  assert.equal(await copyShareLink(locationLike, {
    clipboard: { writeText: async (value: string) => { clipboardValue = value; } },
  }), true);
  assert.equal(clipboardValue, expected);

  let fallbackValue = '';
  const input = {
    value: '',
    style: {},
    setAttribute() {},
    select() {},
    remove() {},
  };
  const documentLike = {
    body: { append() {} },
    createElement: () => input,
    execCommand: (command: string) => {
      fallbackValue = command === 'copy' ? input.value : '';
      return command === 'copy';
    },
  };
  assert.equal(await copyShareLink(locationLike, {
    clipboard: { writeText: async () => { throw new Error('clipboard unavailable'); } },
    document: documentLike,
  }), true);
  assert.equal(fallbackValue, expected);
  assert.equal(await copyShareLink(locationLike, {
    clipboard: { writeText: async () => { throw new Error('clipboard unavailable'); } },
  }), false);

  const publicDir = path.resolve('public');
  const html = fs.readFileSync(path.join(publicDir, 'share.html'), 'utf8');
  const script = fs.readFileSync(path.join(publicDir, 'share.js'), 'utf8');
  assert.match(html, /id="copyShareLink"/);
  assert.match(html, /复制分享链接/);
  assert.match(script, /copyShareLink\(location\)/);
  assert.match(script, /download\.href = `\$\{image\.originalUrl\}\?download=1`/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../scripts/build-site.mjs';
import { collectPackage, decodePackage, writePackage } from '../lib/package.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function extractLocalRefs(html) {
  const refs = [];
  const pattern = /(?:href|src|data-shot-src)="([^"]+)"/g;
  for (const match of html.matchAll(pattern)) {
    const value = match[1];
    if (!value || value.startsWith('http://') || value.startsWith('https://') || value.startsWith('#') || value.startsWith('mailto:')) {
      continue;
    }
    refs.push(value);
  }
  return refs;
}

test('buildSite CLI generates bilingual pages with valid assets through a linked checkout', () => {
  const temp = mkdtempSync(join(tmpdir(), 'agy-max-site-'));
  const checkout = join(temp, 'checkout');
  const outDir = join(temp, 'site');
  try {
    symlinkSync(root, checkout, process.platform === 'win32' ? 'junction' : 'dir');
    const result = JSON.parse(execFileSync(process.execPath, [join(checkout, 'scripts/build-site.mjs'), outDir], { encoding: 'utf8' }));
    assert.equal(result.images, 18);
    assert.equal(existsSync(join(outDir, '.nojekyll')), true);

    for (const relPage of ['index.html', 'zh/index.html']) {
      const pagePath = join(outDir, relPage);
      assert.equal(existsSync(pagePath), true, `missing ${relPage}`);
      const html = readFileSync(pagePath, 'utf8');
      assert.equal(html.match(/class="release-ver mono">([^<]+)/)?.[1], `v${result.version}`, `${relPage}: newest changelog entry`);
      assert.equal(html.includes('·'), false, `${relPage} must not contain middle dot separators`);

      assert.ok(html.includes(relPage === 'index.html' ? './assets/images/en/usage-overview.png' : '../assets/images/usage-overview.png'));
      for (const ref of extractLocalRefs(html)) {
        const resolved = resolve(dirname(pagePath), ref);
        const target = ref.endsWith('/') ? join(resolved, 'index.html') : resolved;
        assert.equal(existsSync(target), true, `broken relative ref ${ref} in ${relPage}`);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('buildSite refuses an output path that would erase its source directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-max-site-source-'));
  const marker = join(root, 'keep-me.txt');
  try {
    writeFileSync(join(root, 'package.json'), '{"version":"1.0.0"}');
    writeFileSync(marker, 'source must survive');
    mkdirSync(join(root, 'site'), { recursive: true });
    writeFileSync(join(root, 'site', 'content.mjs'), 'source site must survive');
    assert.throws(() => buildSite({ root, outDir: root }), /output|source|源码|输出/);
    assert.throws(() => buildSite({ root, outDir: join(root, 'site') }), /output|source|源码|输出/);
    assert.equal(readFileSync(marker, 'utf8'), 'source must survive');
    assert.equal(readFileSync(join(root, 'site', 'content.mjs'), 'utf8'), 'source site must survive');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('site directory and build-site script stay excluded from release bundle', () => {
  const bundle = collectPackage(root);
  const paths = bundle.files.map(file => file.path);
  assert.equal(paths.some(p => p.startsWith('site/')), false);
  assert.equal(paths.includes('scripts/build-site.mjs'), false);
});

test('building a release in a checkout excludes untracked drafts from both archives', t => {
  const temp = mkdtempSync(join(tmpdir(), 'agy-release-files-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'src');
  const run = (...args) => execFileSync('git', ['-C', checkout, ...args]);
  writePackage(collectPackage(root), checkout);
  run('init', '-q');
  run('add', '--all');
  writeFileSync(join(checkout, 'docs', 'local-draft.md'), 'not for release');
  const { bundle: pkg, zip } = JSON.parse(execFileSync(process.execPath, [join(checkout, 'scripts/build-release.mjs'), temp]));
  assert.equal(decodePackage(readFileSync(join(temp, pkg))).files.some(file => file.path === 'docs/local-draft.md'), false);
  assert.equal(readFileSync(join(temp, zip)).includes('docs/local-draft.md'), false);
});

test('the bilingual marketplace uses the newest compatible build per id, independent of catalog order', async () => {
  const { renderPage } = await import('../site/render.mjs');
  const plugin = (id, name, version, coreApi, recommended = false) =>
    ({ id, displayName:{ en:name }, version, coreApi, recommended });
  const plugins = [
    plugin('notes','Current Notes','3.0.1',4,true),
    plugin('notes','Older Notes','3.0.0',4,true),
    plugin('notes','Previous API','2.0.0',2),
    plugin('retired','Retired Edition','1.0.0',2),
    plugin('theme','Compatible Theme','2.0.0',4),
    plugin('next','Future Edition','4.0.0',5),
    {...plugin('strict','Future Core','2.0.0',4),coreRange:'>=9.0.0'}
  ];
  for (const locale of ['zh','en']) for (const catalog of [plugins,[...plugins].reverse()]) {
    const html = renderPage({locale, version:'1.6.1', assetPrefix:'./', plugins:catalog});
    assert.equal(html.match(/class="pillar-card module-card"/g)?.length,2);
    assert.match(html,/Current Notes/);
    assert.match(html,/Compatible Theme/);
    assert.doesNotMatch(html,/Retired Edition|Older Notes|Previous API|Future Edition|Future Core/);
    assert.match(html,locale==='zh'?/兼容 2 款插件，其中 1 款/:/supports 2 plugins. The recommended set includes 1/);
  }
});

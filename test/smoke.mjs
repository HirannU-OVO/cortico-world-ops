/**
 * 行为冒烟：每个工具至少一条「不回退就红」的断言。
 * 用临时目录，跑完自己清理；不碰用户真实文件。
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, statSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ops } from '../src/ops.ts';
import { gitOp as git } from '../src/git.ts';
import { imageOp } from '../src/image.ts';
import { buildTools, loadDescribe } from '../src/tools.ts';
import { fetchUrl as fetchTool } from '../src/net.ts';
import { readStashed, summarizeIfLong } from '../src/results.ts';
import { resolveLimits, opsConfigGroups, missingDefaults, cloneDefaults, CONFIG_ITEMS } from '../src/config.ts';
import { seedConfigFile } from '../src/seed.ts';
import { looksPowerShellScript, pickEngine, resolveEngine, shellEnv } from '../src/shell.ts';
import { POSIX_DENIED_ROOTS, isDeniedWriteTargetOn, resolvePath } from '../src/paths.ts';
import { OpsWorld } from '../src/definition.ts';

const ops = new Ops();

const IS_WIN = process.platform === 'win32';

// 回执里的条目要按「整行」判，不能拿子串当「有目录条目」：POSIX 上 `sub/b.md` 里就含 `sub/`
const outLines = (text) => text.split('\n').map((line) => line.trim());
const hasDirEntry = (text, name) => outLines(text).includes(`${name}/`);
const hasFileEntry = (text, name) => outLines(text).includes(name);


/**
 * 平台等价写法：ops_sh 在 Windows 默认 PowerShell、在 macOS / Linux 默认 bash。
 * 用例正文统一从这里取，别把 PowerShell 语法写死在断言里。
 */
const SH = IS_WIN
  ? {
      lang: 'powershell',
      scriptExt: '.ps1',
      echo: (text) => `Write-Output ${JSON.stringify(text)}`,
      sleep: (sec) => `Start-Sleep -Seconds ${sec}`,
      readFirstLine: (rel) => `[IO.File]::ReadAllLines('${rel}')[0]`,
      noisyScript: '1..400 | ForEach-Object { if ($_ -eq 200) { "ERROR key-line-200" } else { "noise line $_" } }',
      longScript: '1..60 | ForEach-Object { ("x" * 200) + " line $_" }',
      writeThenFail: (path) => `Set-Content -Path '${path}' -Value x; throw "boom"`,
    }
  : {
      lang: 'bash',
      scriptExt: '.sh',
      echo: (text) => `printf '%s\\n' ${JSON.stringify(text)}`,
      sleep: (sec) => `sleep ${sec}`,
      readFirstLine: (rel) => `cat '${rel}'`,
      noisyScript: "seq 1 400 | awk '{ if ($1 == 200) print \"ERROR key-line-200\"; else print \"noise line \" $1 }'",
      longScript: 'awk \'BEGIN { s = ""; for (i = 0; i < 200; i++) s = s "x"; for (j = 1; j <= 60; j++) printf "%s line %d\\n", s, j }\'',
      writeThenFail: (path) => `printf x > '${path}'; exit 1`,
    };
const root = mkdtempSync(join(tmpdir(), 'ops-smoke-'));
let failures = 0;

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

try {
  // ── ops_write ──────────────────────────────────────────────────────────
  const file = join(root, 'note.md', 'demo.txt');
  const w1 = ops.write({ path: file, content: 'alpha\nbeta\ngamma\n' });
  check('write 建目录并写盘', w1.startsWith('[ok write]') && readFileSync(file, 'utf8').includes('beta'), w1);

  const w2 = ops.write({ path: file, content: 'delta\n', mode: 'append' });
  check('write append 追加', w2.startsWith('[ok write]') && readFileSync(file, 'utf8').endsWith('delta\n'), w2);

  // ── ops_read ───────────────────────────────────────────────────────────
  const r1 = ops.read({ path: file });
  check('read 带行号', /^1\| alpha$/m.test(r1), r1);
  const r2 = ops.read({ path: file });
  check('read 未变时回 unchanged', r2.startsWith('[ok unchanged]'), r2);
  const r3 = ops.read({ path: file, fresh: true });
  check('read fresh 强制重发', r3.includes('1| alpha'), r3);
  const r4 = ops.read({ path: file, offset: 2, limit: 1 });
  check('read offset/limit 生效', r4.includes('2| beta') && !r4.includes('3| gamma'), r4);
  const r5 = ops.read({ path: join(root, 'nope.txt') });
  check('read 缺文件回 E_READ', r5.startsWith('[err E_READ]'), r5);

  // 大文件必须封顶
  const big = join(root, 'big.txt');
  writeFileSync(big, Array.from({ length: 5000 }, (_, i) => `line ${i} `.repeat(6)).join('\n'), 'utf8');
  const rBig = ops.read({ path: big });
  check('read 大文件被截断并给续读指针', rBig.includes('[next]') && rBig.length < 20000, `${rBig.length} 字符`);

  // ── ops_patch ──────────────────────────────────────────────────────────
  const p1 = ops.patch({ path: file, old: 'gamma', new: 'GAMMA!' });
  check('patch 唯一匹配替换成功', p1.startsWith('[ok patch]') && readFileSync(file, 'utf8').includes('GAMMA!'), p1);

  const dup = join(root, 'dup.txt');
  writeFileSync(dup, 'same\nsame\n', 'utf8');
  const p2 = ops.patch({ path: dup, old: 'same', new: 'diff' });
  check('patch 多处匹配回 E_AMBIGUOUS', p2.startsWith('[err E_AMBIGUOUS]'), p2);

  const p3 = ops.patch({ path: dup, old: 'same', new: 'diff', all: true });
  check('patch all=true 全换', p3.startsWith('[ok patch]') && readFileSync(dup, 'utf8') === 'diff\ndiff\n', p3);

  const p4 = ops.patch({ path: file, old: '不存在的原文', new: 'x' });
  check('patch 找不到回 E_NOTFOUND', p4.startsWith('[err E_NOTFOUND]'), p4);

  // ── ops_find ───────────────────────────────────────────────────────────
  mkdirSync(join(root, 'sub'), { recursive: true });
  writeFileSync(join(root, 'sub', 'other.md'), 'TODO: 修一下\nnothing\n', 'utf8');
  const f1 = ops.find({ pattern: 'TODO', path: root, mode: 'content' });
  check('find content 命中并带行号', f1.includes('other.md:1') && f1.includes('TODO'), f1);
  const f2 = ops.find({ pattern: '**/*.md', path: root, mode: 'files' });
  check('find files 按 glob 列出', f2.includes('other.md'), f2);
  const f3 = ops.find({ pattern: '[[[', path: root, mode: 'content' });
  check('find 非法正则回 E_REGEX', f3.startsWith('[err E_REGEX]'), f3);
  const f4 = ops.find({ pattern: 'zzz-不存在', path: root, mode: 'content' });
  check('find 无命中时给下一步建议', f4.includes('[next]'), f4);

  // ── ops_sh ─────────────────────────────────────────────────────────────
  const s1 = await ops.sh({ command: SH.echo('你好 ops') });
  check(`sh(${SH.lang}) 正常返回并保住中文`, s1.startsWith('[ok sh]') && s1.includes('你好 ops'), s1);
  const s2 = await ops.sh({ command: 'no-such-cmd-xyz' });
  check('sh 失败回 E_EXIT 且标 effect unknown', s2.startsWith('[err E_EXIT]') && s2.includes('[effect unknown]'), s2);

  // ── ops_tree ───────────────────────────────────────────────────────────
  const t1 = ops.tree({ path: root, depth: 2 });
  check(
    'tree 列出目录结构',
    t1.startsWith('[ok tree]') && outLines(t1).includes('📁 sub') && outLines(t1).some((line) => line.endsWith('big.txt')),
    t1,
  );
  const t2 = ops.tree({ path: join(root, '不存在') });
  check('tree 不存在的目录回 E_PATH', t2.startsWith('[err E_PATH]'), t2);

  // ── ops_git ────────────────────────────────────────────────────────────
  const g1 = await git({ path: tmpdir() });
  check('git 非仓库路径回 E_GIT', g1.startsWith('[err E_GIT]'), g1);
  const selfRepo = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const g2 = await git({ path: selfRepo, mode: 'status' });
  check('git status 能在真实仓库上跑', g2.startsWith('[ok git status]'), g2);
  const g3 = await git({ path: selfRepo, mode: 'log', maxLines: 5 });
  check('git log 有界返回', g3.startsWith('[ok git log]') || g3.startsWith('[err E_GIT]'), g3);

  // ── ops_batch ──────────────────────────────────────────────────────────
  const b1 = await ops.batch({
    reads: [{ path: file }],
    finds: [{ pattern: 'TODO', path: root, mode: 'content' }],
    shells: [{ command: SH.echo('batch-ok') }],
  });
  check('batch 一次跑三类且汇总', b1.startsWith('[ok batch]') && b1.includes('batch-ok') && b1.includes('— read #1'), b1);
  const b2 = await ops.batch({});
  check('batch 空参数回 E_INPUT', b2.startsWith('[err E_INPUT]'), b2);

  // batch 里批量改多个文件：这是「改代码」的主路径
  const fileA = join(root, 'code', 'a.ts');
  const fileB = join(root, 'code', 'b.ts');
  ops.write({ path: fileA, content: 'const a = 1;\nexport { a };\n' });
  ops.write({ path: fileB, content: 'const b = 1;\nexport { b };\n' });
  const b3 = await ops.batch({
    patches: [
      { path: fileA, old: 'const a = 1;', new: 'const a = 42;' },
      { path: fileB, old: 'const b = 1;', new: 'const b = 43;' },
    ],
  });
  const patched = readFileSync(fileA, 'utf8').includes('42') && readFileSync(fileB, 'utf8').includes('43');
  check('batch 批量打补丁（多文件一次改完）', b3.startsWith('[ok batch]') && b3.includes('改 2') && patched, b3);
  const b4 = await ops.batch({
    patches: [
      { path: fileA, old: '不存在的片段', new: 'x' },
      { path: fileB, old: 'const b = 43;', new: 'const b = 44;' },
    ],
  });
  check('batch 一条失败不影响后续', b4.includes('失败 1') && readFileSync(fileB, 'utf8').includes('44'), b4);

  // ── ops_fetch（本地假服务器，不依赖外网）─────────────────────────────
  const server = createServer((req, res) => {
    if (req.url === '/html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>测试页</title><style>.a{color:red}</style></head><body>'
          + '<script>var secret=1</script><nav>导航菜单</nav>'
          + '<h1>标题</h1><p>正文 &amp; 实体</p></body></html>',
      );
    } else if (req.url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"a":1,"b":[2,3]}');
    } else if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('x'.repeat(5000));
    } else {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><p>没有这个页面</p></body></html>');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const h = await fetchTool({ url: `${base}/html` });
    check(
      'fetch 剥标签、留标题、解实体',
      h.startsWith('[ok fetch]') && h.includes('测试页') && h.includes('正文 & 实体'),
      h,
    );
    check('fetch 丢掉 script/nav 里的内容', !h.includes('secret') && !h.includes('导航菜单'), h);

    const j = await fetchTool({ url: `${base}/json` });
    check('fetch JSON 自动格式化', j.includes('"a": 1'), j);

    const big = await fetchTool({ url: `${base}/big`, maxChars: 200 });
    check('fetch 正文按 maxChars 封顶并给 next', big.includes('[next]') && big.length < 600, `${big.length} 字符`);

    const missing = await fetchTool({ url: `${base}/nope` });
    check('fetch 4xx 明确标注', missing.includes('[note] HTTP 404'), missing);

    const badScheme = await fetchTool({ url: 'file:///C:/Windows/win.ini' });
    check('fetch 非 http(s) 回 E_INPUT', badScheme.startsWith('[err E_INPUT]'), badScheme);

    const rawHtml = await fetchTool({ url: `${base}/html`, raw: true });
    check('fetch raw=true 保留原始标签', rawHtml.includes('<h1>') && rawHtml.includes('<script>'), rawHtml.slice(0, 200));

    const dead = await fetchTool({ url: 'http://127.0.0.1:1/x' });
    check('fetch 连不上回 E_FETCH', dead.startsWith('[err E_FETCH]'), dead);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }


  // ── 新特性：find context / since ──────────────────────────────────────
  const ctxDir = join(root, 'ctx');
  mkdirSync(ctxDir, { recursive: true });
  const ctxFile = join(ctxDir, 'ctx.txt');
  writeFileSync(ctxFile, ['L1 前文', 'L2 前文', 'L3 命中标记', 'L4 后文', 'L5 后文'].join('\n'), 'utf8');
  const fc = ops.find({ pattern: '命中标记', path: ctxDir, mode: 'content', context: 1 });
  check(
    'find context 带前后各一行',
    fc.includes('ctx.txt:2') && fc.includes('ctx.txt:3>') && fc.includes('ctx.txt:4') && !fc.includes('ctx.txt:1 '),
    fc,
  );

  const sinceRecent = ops.find({ pattern: '**/*.txt', path: ctxDir, mode: 'files', since: '10m' });
  check('find since=10m 能看见刚写的文件', sinceRecent.includes('ctx.txt'), sinceRecent);
  const sinceOld = ops.find({ pattern: '**/*.txt', path: ctxDir, mode: 'files', since: '1s' });
  const sinceBad = ops.find({ pattern: 'x', path: ctxDir, mode: 'files', since: '一会儿以前' });
  check('find since 看不懂时回 E_INPUT', sinceBad.startsWith('[err E_INPUT]'), sinceBad);

  // ── 新特性：sh filter ─────────────────────────────────────────────────
  const scriptPath = join(root, `noisy${SH.scriptExt}`);
  writeFileSync(scriptPath, SH.noisyScript, 'utf8');
  const noisy = await ops.sh({ scriptPath });
  check('sh 头尾截断会丢掉中间行', !noisy.includes('key-line-200'), '第 60 行不该出现（被截断）');
  const filtered = await ops.sh({ scriptPath, filter: 'ERROR' });
  check(
    'sh filter 只留匹配行并报命中数',
    filtered.includes('key-line-200') && filtered.includes('[filter] stdout 命中 1 行'),
    filtered,
  );
  const filteredCtx = await ops.sh({ scriptPath, filter: 'ERROR', filterContext: 1 });
  check('sh filterContext 带上相邻行', filteredCtx.includes('noise line 199') || filteredCtx.includes('noise line 201'), filteredCtx);
  const badFilter = await ops.sh({ command: SH.echo('ok'), filter: '[[' });
  check('sh filter 非法正则回 E_REGEX', badFilter.startsWith('[err E_REGEX]'), badFilter);

  // ── 新特性：fetch POST / headers ──────────────────────────────────────
  const postServer = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, auth: req.headers['x-token'] ?? '', body }));
    });
  });
  await new Promise((resolve) => postServer.listen(0, '127.0.0.1', resolve));
  const postPort = postServer.address().port;
  try {
    const posted = await fetchTool({
      url: `http://127.0.0.1:${postPort}/echo`,
      method: 'POST',
      body: '{"ping":1}',
      headers: ['X-Token: secret123'],
    });
    check('fetch POST 带 body 与自定义头', posted.includes('"method": "POST"') && posted.includes('secret123'), posted);
    const getWithBody = await fetchTool({ url: `http://127.0.0.1:${postPort}/echo`, body: 'x' });
    check('fetch GET 带 body 回 E_INPUT', getWithBody.startsWith('[err E_INPUT]'), getWithBody);
    const badHeader = await fetchTool({ url: `http://127.0.0.1:${postPort}/echo`, headers: ['没有冒号'] });
    check('fetch 请求头格式不对回 E_INPUT', badHeader.startsWith('[err E_INPUT]'), badHeader);
  } finally {
    await new Promise((resolve) => postServer.close(resolve));
  }

  // ── 新特性：batch from / $prev ────────────────────────────────────────
  const fromBatch = await ops.batch({
    finds: [{ pattern: '**/*.txt', path: ctxDir, mode: 'files' }],
    reads: [{ from: '1' }],
  });
  check(
    'batch 用 from 把 find 结果直接读掉',
    fromBatch.includes('由 from 展开 1 次读') && fromBatch.includes('命中标记'),
    fromBatch,
  );
  const prevBatch = await ops.batch({
    finds: [{ pattern: 'ctx.txt', path: ctxDir, mode: 'files' }],
    reads: [{ path: '$prev' }],
  });
  check('batch 用 $prev 传单个路径', prevBatch.includes('ctx.txt') && !prevBatch.includes('[err'), prevBatch);
  const missingRef = await ops.batch({ reads: [{ from: '1' }] });
  check('batch from 指向不存在的 finds 会报错', missingRef.includes('E_BATCH_REF'), missingRef);

  // ── 新特性：read 拒绝二进制 ───────────────────────────────────────────
  const binFile = join(root, 'blob.bin');
  writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x00]));
  const binRead = ops.read({ path: binFile });
  check('read 二进制文件直接拒绝', binRead.startsWith('[err E_BINARY]'), binRead);

  // ── ops_image：读图并随回执附字节 ────────────────────────────────────────
  // 1×1 真实 PNG（黑点），不是占位字节。
  const PNG_1PX = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const pngFile = join(root, 'pixel.png');
  writeFileSync(pngFile, PNG_1PX);

  const img1 = await imageOp({ path: pngFile });
  check(
    'ops_image 附上单张图片',
    typeof img1 === 'object' && img1.blobs?.length === 1
      && img1.blobs[0].mime === 'image/png' && img1.text.startsWith('[ok image]'),
    String(typeof img1 === 'object' ? img1.text : img1).slice(0, 120),
  );

  const img2 = await imageOp({ path: pngFile, paths: [pngFile, pngFile] });
  check('ops_image 多路径去重合并', typeof img2 === 'object' && img2.blobs?.length === 1, String(typeof img2 === 'object' ? img2.text : img2));

  const img3 = await imageOp({ path: join(root, 'missing.png') });
  check('ops_image 缺文件回 E_PATH', typeof img3 === 'string' && img3.startsWith('[err E_PATH]'), img3);

  const img4 = await imageOp({ path: join(root, 'blob.bin') });
  check('ops_image 不认的扩展名回 E_MIME', typeof img4 === 'string' && img4.startsWith('[err E_MIME]'), img4);

  const img5 = await imageOp({});
  check('ops_image 空参数回 E_INPUT', typeof img5 === 'string' && img5.startsWith('[err E_INPUT]'), img5);

  const img6 = await imageOp({ paths: [pngFile, join(root, 'missing.png')] });
  check(
    'ops_image 部分失败时好图照附、坏图说明',
    typeof img6 === 'object' && img6.blobs?.length === 1 && img6.text.includes('[err E_PATH]'),
    String(typeof img6 === 'object' ? img6.text : img6).slice(0, 120),
  );

  const pngA = join(root, 'a.png');
  const pngB = join(root, 'b.png');
  const pngC = join(root, 'c.png');
  const pngD = join(root, 'd.png');
  for (const p of [pngA, pngB, pngC, pngD]) writeFileSync(p, PNG_1PX);
  const img7 = await imageOp({ paths: [pngA, pngB, pngC, pngD] }, resolveLimits({ image: { maxFiles: 2 } }));
  check(
    'ops_image 张数上限听面板值',
    typeof img7 === 'string' && img7.includes('一次最多 2 张'),
    String(typeof img7 === 'string' ? img7 : JSON.stringify(img7).slice(0, 120)),
  );

  // buildTools 接线：blobs 必须原样透传到宿主回执。
  const wired = buildTools(new Ops(), loadDescribe().tools).find((t) => t.name === 'ops_image');
  const wiredOut = await wired.handler({ path: pngFile });
  check(
    'buildTools 透传 blobs 到回执',
    typeof wiredOut === 'object' && wiredOut.blobs?.length === 1 && typeof wiredOut.text === 'string',
    String(typeof wiredOut === 'object' ? wiredOut.text : wiredOut).slice(0, 120),
  );

  // ── ops_image 图生文：面板配了看图模型时回执带 [vision] 描述 ──────────────
  const visionSeen = { model: '', auth: '' };
  const visionServer = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let got = {};
      try { got = JSON.parse(body); } catch { /* 坏请求按无图处理 */ }
      const content = got?.messages?.[0]?.content;
      const hasImg = Array.isArray(content)
        && content.some((p) => p?.type === 'image_url' && String(p?.image_url?.url || '').startsWith('data:image/png;base64,'));
      visionSeen.model = String(got?.model ?? '');
      visionSeen.auth = String(req.headers.authorization ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: hasImg ? '测试描述：一张黑点图' : 'no image part' } }] }));
    });
  });
  await new Promise((resolve) => visionServer.listen(0, '127.0.0.1', resolve));
  const visionPort = visionServer.address().port;
  try {
    const vLimits = resolveLimits({
      image: { visionModel: 'test-vision', visionBaseUrl: `http://127.0.0.1:${visionPort}/v1`, visionKey: 'test-key' },
    });
    const imgV = await imageOp({ path: pngFile }, vLimits);
    check(
      'ops_image 配了看图模型回执带 [vision] 描述',
      typeof imgV === 'object' && imgV.text.includes('[vision]') && imgV.text.includes('测试描述'),
      String(typeof imgV === 'object' ? imgV.text : imgV).slice(0, 200),
    );
    check('看图请求带上模型名与密钥', visionSeen.model === 'test-vision' && visionSeen.auth === 'Bearer test-key', JSON.stringify(visionSeen));

    // 面板密钥留空时回退环境变量 OPS_VISION_KEY。
    process.env.OPS_VISION_KEY = 'env-key';
    try {
      const imgEnv = await imageOp(
        { path: pngFile },
        resolveLimits({ image: { visionModel: 'test-vision', visionBaseUrl: `http://127.0.0.1:${visionPort}/v1`, visionKey: '' } }),
      );
      check(
        '看图密钥留空回退环境变量 OPS_VISION_KEY',
        typeof imgEnv === 'object' && imgEnv.text.includes('[vision]') && visionSeen.auth === 'Bearer env-key',
        `auth=${visionSeen.auth}`,
      );
    } finally {
      delete process.env.OPS_VISION_KEY;
    }

    const imgNoV = await imageOp({ path: pngFile });
    check(
      'ops_image 没配看图模型不带 [vision]',
      typeof imgNoV === 'object' && !imgNoV.text.includes('[vision]'),
      String(typeof imgNoV === 'object' ? imgNoV.text : imgNoV).slice(0, 120),
    );
  } finally {
    visionServer.close();
  }

  // ── 新特性：git add / commit / push（本地裸库当远端）──────────────────
  const repoDir = join(root, 'gitcheck');
  const bareDir = join(root, 'bare.git');
  mkdirSync(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '--bare', '-q', bareDir]);
  await execFileAsync('git', ['init', '-q'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'test'], { cwd: repoDir });
  await execFileAsync('git', ['remote', 'add', 'origin', bareDir], { cwd: repoDir });
  writeFileSync(join(repoDir, 'a.txt'), 'hello\n', 'utf8');

  const gAdd = await git({ path: repoDir, mode: 'add', all: true });
  check('git add -A 暂存成功', gAdd.startsWith('[ok git add]') && gAdd.includes('a.txt'), gAdd);
  const gCommitNoMsg = await git({ path: repoDir, mode: 'commit' });
  check('git commit 缺 message 被拒', gCommitNoMsg.startsWith('[err E_INPUT]'), gCommitNoMsg);
  const gCommit = await git({ path: repoDir, mode: 'commit', message: 'test: 首次提交' });
  check('git commit 带 message 成功', gCommit.startsWith('[ok git commit]'), gCommit);
  const gPush = await git({ path: repoDir, mode: 'push' });
  check('git push 先打印计划再推', gPush.includes('[plan] 将推送') && gPush.includes('[ok git push]'), gPush);
  const outsidePath = IS_WIN ? 'C:\\Windows\\win.ini' : '/etc/hosts';
  const outside = await git({ path: repoDir, mode: 'add', paths: [outsidePath] });
  check('git add 仓库外路径被拒', outside.startsWith('[err E_OUTSIDE]'), outside);


  // ── 长回执转存 + ops_result 取回 ────────────────────────────────────────
  const bigRaw = await ops.sh({ command: SH.longScript });
  const bigOut = summarizeIfLong(bigRaw, 'ops_sh');
  check('超长回执被压成摘要（不再是全文）', bigOut.length < 4000, `${bigOut.length} 字符`);
  const refMatch = /\[ref (r[0-9a-z]+)\]/.exec(bigOut);
  check('摘要里给出 ref', Boolean(refMatch), bigOut.slice(0, 200));
  if (refMatch) {
    const fetched = readStashed({ ref: refMatch[1], offset: 0, maxChars: 200 });
    check('ops_result 能按 ref 取回', fetched.startsWith('[ok result]') && fetched.includes('line'), fetched.slice(0, 200));
    const paged = readStashed({ ref: refMatch[1], offset: 200, maxChars: 100 });
    check('ops_result 支持偏移分页', paged.includes('offset') || paged.includes('第 200-'), paged.slice(0, 120));
    const missing = readStashed({ ref: 'r-not-exist' });
    check('ops_result 引用不存在回 E_REF', missing.startsWith('[err E_REF]'), missing);
  }


  // ── 配置项：面板改完即时生效 ───────────────────────────────────────────
  const tight = resolveLimits({ read: { lines: 25 }, sh: { head: 12, tail: 6 }, fetch: { chars: 900 } });
  check('resolveLimits 读得到面板值', tight.readLines === 25 && tight.shHead === 12 && tight.fetchChars === 900, JSON.stringify(tight));
  const clamped = resolveLimits({ read: { lines: 999999 }, find: { maxResults: -5 } });
  check(
    'resolveLimits 越界会夹紧',
    clamped.readLines === 2000 && clamped.findResults === 5,
    JSON.stringify(clamped),
  );
  const imgLimits = resolveLimits({ image: { maxMb: 30, maxTotalMb: 0, maxFiles: 99 } });
  check(
    '看图上限听面板值且越界夹紧',
    imgLimits.imageMaxMb === 30 && imgLimits.imageMaxTotalMb === 1 && imgLimits.imageMaxFiles === 20,
    JSON.stringify(imgLimits),
  );
  check(
    '看图上限默认 15 MB / 40 MB / 6 张',
    (() => { const d = resolveLimits(undefined); return d.imageMaxMb === 15 && d.imageMaxTotalMb === 40 && d.imageMaxFiles === 6; })(),
    JSON.stringify(resolveLimits(undefined)),
  );

  const longFile = join(root, 'long.txt');
  writeFileSync(longFile, Array.from({ length: 60 }, (_, i) => `row ${i + 1}`).join('\n'), 'utf8');
  const tightOps = new Ops(() => resolveLimits({ read: { lines: 25 } }));
  const tightRead = tightOps.read({ path: longFile });
  const tightLines = tightRead.split('\n').filter((l) => /^\d+\| /.test(l)).length;
  check('ops_read 听从面板的默认行数', tightLines === 25, `给了 ${tightLines} 行`);

  const tightSum = summarizeIfLong('y'.repeat(3000), 'ops_sh', 1000);
  check('转存阈值可调（1000 就转）', tightSum.includes('[ref ') && tightSum.length < 2500, `${tightSum.length} 字符`);
  const looseSum = summarizeIfLong('y'.repeat(3000), 'ops_sh', 10000);
  check('阈值调大就不转存', !looseSum.includes('[ref ') && looseSum.length === 3000, `${looseSum.length} 字符`);

  // 环境提示词：模板变量注入（os / shell / home），且渲染后仍在 800 字预算内
  const cfg = new OpsWorld({ cfg: {} });
  const varsStart = Date.now();
  const envVars = cfg.envPromptVars();
  const varsCost = Date.now() - varsStart;
  const promptFile = fileURLToPath(new URL('../src/ENV_PROMPT.md', import.meta.url));
  const promptText = readFileSync(promptFile, 'utf8');
  // 与宿主 core/template.ts 同一条正则与语义：未声明的占位符原样保留，
  // 声明了但值为空时用 `| 缺省文案`，没有缺省就是空串。
  const HOST_PLACEHOLDER = /\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g;
  const renderLikeHost = (tpl) => tpl.replace(HOST_PLACEHOLDER, (whole, name, fallback) => {
    if (!Object.prototype.hasOwnProperty.call(envVars, name)) return whole;
    const value = envVars[name] ?? '';
    if (value !== '') return value;
    return fallback === undefined ? '' : fallback.trim();
  });
  const placeholders = [...promptText.matchAll(HOST_PLACEHOLDER)].map((m) => m[1]);
  const declaredVars = (cfg.webUi('zh').promptDocs?.[0]?.vars ?? []).map((v) => v.name);
  const renderedPrompt = renderLikeHost(promptText);
  check(
    '环境提示词注入 ops.os / ops.shell / ops.home 三个变量',
    Boolean(envVars['ops.os'] && envVars['ops.shell'] && envVars['ops.home']),
    JSON.stringify(envVars),
  );
  check(
    'envPromptVars 不做进程探测（前缀装配是热路径，探测会卡主循环）',
    varsCost < 100,
    `${varsCost}ms`,
  );
  check(
    '提示词模板每个占位符都有变量、也在 promptDocs 里声明过，且正文直接从 - 开始（不占标题行）',
    placeholders.length === 3
      && placeholders.every((k) => typeof envVars[k] === 'string' && envVars[k].length > 0)
      && placeholders.every((k) => declaredVars.includes(k))
      && promptText.startsWith('- '),
    `placeholders=${placeholders.join(',')} declared=${declaredVars.join(',')}`,
  );
  check(
    '渲染后占位符全部展开并带上真实环境值',
    !renderedPrompt.includes('{{')
      && renderedPrompt.includes(envVars['ops.os'])
      && renderedPrompt.includes(envVars['ops.home'])
      && renderedPrompt.includes(envVars['ops.shell']),
    renderedPrompt.split('\n')[2]?.slice(0, 120),
  );
  const autoPicked = resolveEngine('auto');
  const autoLabel = 'engine' in autoPicked ? autoPicked.engine.label : '';
  check(
    'resolveEngine 的 label 是可直接展示的短标签（形如 pwsh 7.7 / ps 5.1 / bash 5.2）',
    /^(pwsh|ps|bash|sh)\b/.test(autoLabel),
    autoLabel || JSON.stringify(autoPicked),
  );
  check('提示词模板正文包含 ops_batch', promptText.includes('ops_batch'), promptText.slice(0, 120));
  // 宿主 core/prefix.ts 的预算：envPrompt.trim().length > 800 就会每轮刷告警
  check(
    '环境提示词渲染后在宿主 800 字预算内',
    renderedPrompt.trim().length <= 800,
    `${renderedPrompt.trim().length} 字`,
  );
  check(
    '环境提示词保住三条踩过坑的硬规矩（old/new、globs、相对路径）',
    promptText.includes('old') && promptText.includes('globs') && promptText.includes('相对路径'),
    promptText.slice(0, 160),
  );

  const groups = opsConfigGroups();
  const byKey = new Map(groups.flatMap((g) => Object.keys(g.schema.properties).map((k) => [k, g.schema.properties[k]])));
  const props = [...byKey.keys()];
  check(
    '面板按工具分组且键带 worlds.ops 前缀',
    groups.length === 4
      && groups.every((g) => g.owner === 'world:ops' && typeof g.schema.title === 'string' && g.schema.title)
      && props.includes('worlds.ops.image.maxMb')
      && props.every((k) => k.startsWith('worlds.ops.')),
    props.join(','),
  );
  check(
    '每个面板项都有标题',
    props.every((k) => typeof byKey.get(k).title === 'string' && byKey.get(k).title.length > 0),
    props.join(','),
  );

  // 入口转发：宿主从 index.ts 导入，转发里出现悬空导出名会在加载期炸掉。
  const entry = await import('../src/index.ts');
  check(
    '入口 index.ts 可导入（转发导出名不悬空）',
    typeof entry.Ops === 'function' && typeof entry.opsConfigGroups === 'function' && Array.isArray(entry.CONFIG_ITEMS),
    Object.keys(entry).slice(0, 10).join(','),
  );

  // 已存在的段不会自动补默认（内核只用 ??=），所以要自己补：
  const needAll = missingDefaults({});
  check(
    '空配置时补丁覆盖全部项',
    Object.keys(needAll).length === 6 && Object.keys(needAll.read).length === 2 && needAll.result.page === 3000 && needAll.image?.visionModel === '',
    JSON.stringify(needAll),
  );
  const partial = missingDefaults({ read: { lines: 55 } });
  check(
    '只补缺失项，不覆盖用户已改的值',
    partial.read?.lines === undefined && partial.read?.bytes === 8000 && partial.sh?.head === 60,
    JSON.stringify(partial),
  );
  check('全部就位时补丁为空', Object.keys(missingDefaults({ ...needAll })).length === 0, '');

  // 用户改过的不许被覆盖：0 和显式 false 也算「已设置」
  const userSet = missingDefaults({ read: { lines: 0 }, sh: { head: 0, tail: 0 } });
  check(
    '用户设成 0 时不再补默认',
    userSet.read?.lines === undefined && userSet.sh?.head === undefined && userSet.sh?.tail === undefined,
    JSON.stringify(userSet),
  );

  // defaults() 必须是独立拷贝：内核会把返回值当活配置写
  const a = cloneDefaults();
  a.read.lines = 1;
  a.result.page = 1;
  const b = cloneDefaults();
  check('defaults 深拷贝互不影响', b.read.lines === 100 && b.result.page === 3000, JSON.stringify(b));


  // ── 新增配置项的自动覆盖（这次的重点）──────────────────────────────────
  // 单一来源 CONFIG_ITEMS：schema 里每一项都必须有默认值，且缺项补丁必须覆盖它。
  const allPatch = missingDefaults({});
  const missingInPatch = CONFIG_ITEMS
    .map((it) => it.path)
    .filter((path) => {
      let cur = allPatch;
      for (const seg of path.split('.')) {
        if (cur === null || typeof cur !== 'object') return true;
        cur = cur[seg];
      }
      return cur === undefined;
    });
  check('每个配置项都有默认值补丁（加新项自动覆盖）', missingInPatch.length === 0, missingInPatch.join(','));

  const unprefixed = CONFIG_ITEMS.filter((it) => !groups.some((g) => `worlds.ops.${it.path}` in g.schema.properties));
  check('每个配置项都在面板 schema 里', unprefixed.length === 0, unprefixed.map((i) => i.path).join(','));

  const badRange = CONFIG_ITEMS.filter((it) => typeof it.fallback === 'number'
    && (typeof it.schema.minimum === 'number' ? it.fallback < it.schema.minimum : false
      || typeof it.schema.maximum === 'number' ? it.fallback > it.schema.maximum : false));
  check('默认值落在面板范围里', badRange.length === 0, badRange.map((i) => i.path).join(','));

  // 落盘兜底：只补缺项，保留用户值与其它字段
  const seedDir = join(root, 'seedtest');
  mkdirSync(seedDir, { recursive: true });
  const seedFile = join(seedDir, 'config.json');
  writeFileSync(
    seedFile,
    JSON.stringify({ displayName: '测试', worlds: { ops: { enabled: true, read: { lines: 42 } } } }, null, 2),
    'utf8',
  );
  const seeded = seedConfigFile(seedDir, { worlds: { ops: missingDefaults({ read: { lines: 42 } }) } });
  const after = JSON.parse(readFileSync(seedFile, 'utf8'));
  check('seedConfigFile 写回成功', seeded.ok && seeded.added.length > 0, JSON.stringify(seeded));
  check('seed 保留用户已改的值', after.worlds.ops.read.lines === 42, JSON.stringify(after.worlds.ops.read));
  check('seed 补上缺的项', after.worlds.ops.fetch?.chars === 3500, JSON.stringify(after.worlds.ops));
  check('seed 不破坏其它字段', after.displayName === '测试' && after.worlds.ops.enabled === true, JSON.stringify(after).slice(0, 80));

  const noPatch = seedConfigFile(seedDir, { worlds: { ops: {} } });
  check('无缺项时不写文件', noPatch.ok && noPatch.added.length === 0, JSON.stringify(noPatch));

  // ── P0 回归（C 阶段验收用）───────────────────────────────────────────────
  // 每一条都对应方案里一个真实事故或一条硬不变量，退回去就红。
  const wiredAll = buildTools(ops, loadDescribe().tools);
  const toolOf = (toolName) => {
    const found = wiredAll.find((entry) => entry.name === toolName);
    if (!found) throw new Error(`没有 ${toolName}`);
    return found;
  };

  // A1 参数守卫：错传 new_string 必须 E_INPUT，且文件零变化
  const guardFile = join(root, 'guard.txt');
  writeFileSync(guardFile, 'alpha\nbeta\n', 'utf8');
  const guardBefore = readFileSync(guardFile, 'utf8');
  const guardOut = await toolOf('ops_patch').handler({ path: guardFile, old: 'alpha', new_string: 'gamma' });
  check(
    'patch 传 new_string → E_INPUT 且文件零变化',
    typeof guardOut === 'string' && guardOut.startsWith('[err E_INPUT]') && guardOut.includes('请用 new')
      && readFileSync(guardFile, 'utf8') === guardBefore,
    String(guardOut).slice(0, 240),
  );
  const guardDirect = ops.patch({ path: guardFile, old: 'alpha', new_string: 'gamma' });
  check(
    '直接调 ops.patch 也拦 new_string',
    guardDirect.startsWith('[err E_INPUT]') && readFileSync(guardFile, 'utf8') === guardBefore,
    guardDirect.slice(0, 200),
  );
  const writeGuard = await toolOf('ops_write').handler({ path: guardFile, text: '整份清空' });
  check(
    'write 传 text 漏 content → E_INPUT 且没清空原文件',
    typeof writeGuard === 'string' && writeGuard.startsWith('[err E_INPUT]') && writeGuard.includes('content')
      && readFileSync(guardFile, 'utf8') === guardBefore,
    String(writeGuard).slice(0, 240),
  );
  const typeGuard = await toolOf('ops_patch').handler({ path: guardFile, old: 'alpha', new: 123 });
  check('patch 的 new 传数字 → E_INPUT', typeof typeGuard === 'string' && typeGuard.startsWith('[err E_INPUT]'), String(typeGuard).slice(0, 160));

  // A3 删除操作要显式标注
  const delFile = join(root, 'del.txt');
  writeFileSync(delFile, 'keep1\nDROP ME\nkeep2\n', 'utf8');
  const delOut = ops.patch({ path: delFile, old: 'DROP ME\n', new: '' });
  check(
    'patch 显式 new:"" 删除并标明删除操作',
    delOut.startsWith('[ok patch]') && delOut.includes('删除操作') && readFileSync(delFile, 'utf8') === 'keep1\nkeep2\n',
    delOut,
  );

  // A3 反引号 + ${...} 模板字符串必须原样落盘
  const tplFile = join(root, 'tpl.js');
  writeFileSync(tplFile, 'const s = `a${b}`;\n', 'utf8');
  const tplOut = ops.patch({ path: tplFile, old: 'const s = `a${b}`;', new: 'const t = `c${d}`;' });
  check(
    'patch 原样处理反引号与 ${} 模板字符串',
    tplOut.startsWith('[ok patch]') && readFileSync(tplFile, 'utf8') === 'const t = `c${d}`;\n',
    JSON.stringify(readFileSync(tplFile, 'utf8')),
  );

  // A3 CRLF 透明适配：LF 写的多行 old 要能命中，替换后仍是 CRLF
  const crlfFile = join(root, 'crlf.txt');
  writeFileSync(crlfFile, 'one\r\ntwo\r\nthree\r\n', 'utf8');
  const crlfOut = ops.patch({ path: crlfFile, old: 'one\ntwo', new: 'ONE\nTWO' });
  const crlfAfter = readFileSync(crlfFile, 'utf8');
  check(
    'CRLF 文件上 LF 多行 old 命中且保持 CRLF',
    crlfOut.startsWith('[ok patch]') && crlfAfter === 'ONE\r\nTWO\r\nthree\r\n',
    JSON.stringify(crlfAfter),
  );

  // A2 CAS：过期 expectedRevision 必须零改动
  const revFile = join(root, 'rev.txt');
  writeFileSync(revFile, 'v1\n', 'utf8');
  const revOf = (path) => /revision=([0-9a-f]{12})/.exec(ops.read({ path, fresh: true }))?.[1] ?? '';
  const staleRev = revOf(revFile);
  writeFileSync(revFile, 'v2-external\n', 'utf8');
  const conflict = ops.patch({ path: revFile, old: 'v1', new: 'v3', expectedRevision: staleRev });
  check(
    'patch 过期 expectedRevision → E_CONFLICT 且零改动',
    conflict.startsWith('[err E_CONFLICT]') && readFileSync(revFile, 'utf8') === 'v2-external\n',
    conflict,
  );
  const writeConflict = ops.write({ path: revFile, content: 'v4\n', expectedRevision: staleRev });
  check(
    'write 过期 expectedRevision → E_CONFLICT 且零改动',
    writeConflict.startsWith('[err E_CONFLICT]') && readFileSync(revFile, 'utf8') === 'v2-external\n',
    writeConflict,
  );
  const freshRev = revOf(revFile);
  const casOk = ops.patch({ path: revFile, old: 'v2-external', new: 'v2', expectedRevision: freshRev });
  check('patch revision 对得上时正常替换', casOk.startsWith('[ok patch]') && readFileSync(revFile, 'utf8') === 'v2\n', casOk);

  // A3 找不到时必须摊开可见空白 + 首个差异 位置
  const wsFile = join(root, 'ws.txt');
  writeFileSync(wsFile, 'const x = 1;  \nnext line\n', 'utf8');
  const wsOut = ops.patch({ path: wsFile, old: 'const x = 1;\n', new: 'const x = 2;\n' });
  check(
    '尾随空格不匹配 → E_NOTFOUND 给 ␠ 与首个差异位置',
    wsOut.startsWith('[err E_NOTFOUND]') && wsOut.includes('␠') && wsOut.includes('[diff]')
      && wsOut.includes('第 1 行第 13 列'),
    wsOut,
  );

  // A2 写完必须失效读缓存
  const memoFile = join(root, 'memo.txt');
  ops.write({ path: memoFile, content: 'a\n' });
  ops.read({ path: memoFile });
  ops.patch({ path: memoFile, old: 'a', new: 'b' });
  const memoAfter = ops.read({ path: memoFile });
  check('写完再读不会误回 unchanged', !memoAfter.startsWith('[ok unchanged]') && memoAfter.includes('1| b'), memoAfter);

  // A4 单文件直搜：解除「每文件最多 5 条」
  const multiFile = join(root, 'multi.txt');
  writeFileSync(multiFile, `${Array.from({ length: 8 }, (_, i) => `hit ${i + 1}`).join('\n')}\n`, 'utf8');
  const singleHits = ops.find({ pattern: 'hit', path: multiFile, mode: 'content' });
  const singleCount = singleHits.split('\n').filter((line) => /^multi\.txt:\d+:/.test(line)).length;
  check('find 单文件 content 解除 5 条限制', singleCount === 8, `${singleCount} 条：${singleHits.slice(0, 200)}`);
  const singleFilesMode = ops.find({ pattern: '*.md', path: multiFile, mode: 'files' });
  check('find 单文件 files 模式无命中时说明原因', singleFilesMode.includes('[note]'), singleFilesMode);

  // A4 分页：第二页 + context 都要有数据
  const pageFile = join(root, 'page.txt');
  writeFileSync(pageFile, ['a1', 'HIT one', 'a3', 'a4', 'a5', 'HIT two', 'a7'].join('\n'), 'utf8');
  const page1 = ops.find({ pattern: 'HIT', path: pageFile, mode: 'content', maxResults: 1 });
  const cursor = /cursor=([A-Za-z0-9+/=]+)/.exec(page1)?.[1] ?? '';
  const page2 = ops.find({ pattern: 'HIT', path: pageFile, mode: 'content', maxResults: 1, cursor, context: 1 });
  check(
    'find 第 2 页带 context 仍有数据',
    page1.includes('page.txt:2') && Boolean(cursor) && page2.includes('page.txt:6') && !page2.includes('page.txt:2'),
    page2,
  );

  // A5 引擎挡位 + 中文/JSON/cd/管道/超时（本平台默认引擎 + 能跑的显式挡位）
  const engineOf = (shell) => new Ops(() => resolveLimits({ sh: { shell } }));
  const autoOut = await ops.sh({ command: SH.echo('engine-check') });
  check(
    `sh.shell=auto 命中本平台默认引擎（${IS_WIN ? 'pwsh 7' : 'bash'}）`,
    autoOut.startsWith('[ok sh]') && (IS_WIN ? /pwsh 7\./.test(autoOut) : /\bbash\b/.test(autoOut)),
    autoOut.split('\n')[0],
  );
  if (IS_WIN) {
    const psOut = await engineOf('powershell').sh({ command: SH.echo('engine-check') });
    check('sh.shell=powershell 走 5.1 且首行标引擎', /ps 5\.1/.test(psOut), psOut.split('\n')[0]);
    const pwOut = await engineOf('pwsh').sh({ command: SH.echo('engine-check') });
    check('sh.shell=pwsh 走 7 且首行标引擎', /pwsh 7\./.test(pwOut), pwOut.split('\n')[0]);
  } else {
    // 5.1 只在 Windows 上存在：非 Windows 显式选它必须明确报错，而不是硬跑
    const psOut = await engineOf('powershell').sh({ command: SH.echo('engine-check') });
    check(
      'sh.shell=powershell 在非 Windows 上明确回 E_SPAWN',
      psOut.startsWith('[err E_SPAWN]') && psOut.includes('只在 Windows'),
      psOut.split('\n')[0],
    );
    const pwPicked = resolveEngine('pwsh');
    if ('error' in pwPicked) {
      check(`sh.shell=pwsh（本机没装 pwsh，跳过：${pwPicked.error.split('\n')[0]}）`, true, 'skip');
    } else {
      const pwOut = await engineOf('pwsh').sh({ command: SH.echo('engine-check') });
      check('sh.shell=pwsh 走 7 且首行标引擎', /pwsh 7\./.test(pwOut), pwOut.split('\n')[0]);
    }
  }
  check('sh.shell 坏值回落 auto', resolveLimits({ sh: { shell: '乱填' } }).shShell === 'auto', resolveLimits({ sh: { shell: '乱填' } }).shShell);

  // 中文 JSON：Windows 用 ConvertFrom-Json（验 5.1 的 GBK 坑），POSIX 用 node 解析（验 UTF-8 透传）
  const zhJson = join(root, 'zh.json');
  writeFileSync(zhJson, '{"名称":"测试","备注":"中文 JSON"}\n', 'utf8');
  const zhCommand = IS_WIN
    ? `Get-Content -Raw '${zhJson}' | ConvertFrom-Json | ForEach-Object { "名称=$($_.名称) 备注=$($_.备注)" }`
    : `cat '${zhJson}' | node -e "const o=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log('名称='+o['名称']+' 备注='+o['备注'])"`;
  for (const shell of IS_WIN ? ['auto', 'powershell'] : ['auto']) {
    const res = await engineOf(shell).sh({ command: zhCommand });
    check(
      `sh(${shell}) 中文 JSON 不乱码（${IS_WIN ? 'ConvertFrom-Json' : 'node JSON.parse'}）`,
      res.startsWith('[ok sh]') && res.includes('名称=测试') && res.includes('备注=中文 JSON')
        && !res.includes('锟') && !res.includes('\uFFFD'),
      res,
    );
  }

  const cdDir = join(root, 'cdsub');
  mkdirSync(cdDir, { recursive: true });
  writeFileSync(join(cdDir, 'rel.txt'), '相对路径一行\n', 'utf8');
  for (const shell of IS_WIN ? ['auto', 'powershell'] : ['auto']) {
    const res = await engineOf(shell).sh({ command: `cd '${cdDir}'; ${SH.readFirstLine('rel.txt')}`, cwd: root });
    check(
      `sh(${shell}) cd 后相对路径能读到（${IS_WIN ? '[IO.File]' : 'cat'}）`,
      res.startsWith('[ok sh]') && res.includes('相对路径一行'),
      res,
    );
  }

  // 管道把 stderr 合起来：5.1 上 $? 会变 False（踩过的坑）；POSIX 上退出码取管道末端
  const pipeCommand = IS_WIN
    ? 'cmd /c "echo 管道中文 ok 1>&2" 2>&1 | Select-Object -Last 5'
    : `sh -c 'echo 管道中文 ok >&2' 2>&1 | tail -n 5`;
  for (const shell of IS_WIN ? ['auto', 'powershell'] : ['auto']) {
    const res = await engineOf(shell).sh({ command: pipeCommand });
    check(
      `sh(${shell}) 管道合 stderr 不误判失败（${IS_WIN ? '2>&1 | Select-Object' : '2>&1 | tail'}）`,
      res.startsWith('[ok sh]') && res.includes('管道中文 ok'),
      res.slice(0, 300),
    );
  }

  const timeoutStart = Date.now();
  const timeoutOut = await ops.sh({
    command: `${SH.echo('超时前已输出')}; ${SH.sleep(20)}`,
    timeoutMs: 2_500,
  });
  check(
    'sh 短超时 → E_TIMEOUT 且带已输出内容',
    timeoutOut.startsWith('[err E_TIMEOUT]') && timeoutOut.includes('超时前已输出') && timeoutOut.includes('[stdout]')
      && Date.now() - timeoutStart < 15_000,
    timeoutOut.slice(0, 300),
  );
  check('超时回执不再出现「退出码 ?」', !timeoutOut.includes('退出码 ?'), timeoutOut.slice(0, 120));

  // 超时只杀外层进程会留下 node/npm 子进程；这里真起一个孙子进程看它死没死
  const treeSuffix = `${process.pid}-${Date.now()}`;
  const treeMarker = `ops-smoke-tree-${treeSuffix}`;
  await ops.sh({ command: `node -e "setTimeout(()=>{},60000)" ${treeMarker}; ${SH.echo('started')}`, timeoutMs: 2_500 });
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  const treeCheck = IS_WIN
    ? `$c = (Get-CimInstance Win32_Process -Filter "Name='node.exe'"`
      + ` | Where-Object { $_.CommandLine -like '*${treeMarker}*' } | Measure-Object).Count;`
      + ' if ($c -eq 0) { "TREE-CLEAN" } else { "TREE-LEFT:$c" }'
    // 拆开拼 PAT，免得这条检查自己的命令行被 pgrep 匹配到
    : `PAT="ops-smoke-""tree-${treeSuffix}";`
      + ' if pgrep -f "$PAT" >/dev/null 2>&1; then echo TREE-LEFT; else echo TREE-CLEAN; fi';
  const remainOut = await ops.sh({ command: treeCheck, timeoutMs: 20_000 });
  check('超时杀整棵进程树，node 子进程不残留', remainOut.includes('TREE-CLEAN'), remainOut.slice(0, 240));

  const badCwd = await ops.sh({ command: SH.echo('x'), cwd: join(root, 'no-such-dir') });
  check('sh cwd 不存在回 E_PATH', badCwd.startsWith('[err E_PATH]'), badCwd);
  const badCwdFile = await ops.sh({ command: SH.echo('x'), cwd: wsFile });
  check('sh cwd 是文件而非目录也回 E_PATH', badCwdFile.startsWith('[err E_PATH]'), badCwdFile);

  const readonlyFail = await ops.sh({ command: IS_WIN ? `Get-Content '${join(root, 'no-such-file.txt')}'` : `cat '${join(root, 'no-such-file.txt')}'` });
  check(
    'sh 只读命令失败回 E_EXIT 且不乱标 effect unknown',
    readonlyFail.startsWith('[err E_EXIT]') && !readonlyFail.includes('[effect unknown]'),
    readonlyFail.slice(0, 200),
  );
  const writeCmdFail = await ops.sh({ command: SH.writeThenFail(join(root, 'w-guard.txt')) });
  check('sh 有写入的命令失败时标 effect unknown', writeCmdFail.startsWith('[err E_EXIT]') && writeCmdFail.includes('[effect unknown]'), writeCmdFail.slice(0, 200));

  // 给「.ps1 传给 POSIX 引擎」那条用例准备一个脚本文件
  const dummyPs1 = join(root, 'dummy.ps1');
  writeFileSync(dummyPs1, IS_WIN ? 'Write-Output hi' : '# powershell script, unused on posix', 'utf8');

  // A6 超长错误回执封顶
  const longErr = `[err E_EXIT] 头\n${'x'.repeat(9_000)}\n尾标记`;
  const cappedErr = summarizeIfLong(longErr, 'ops_sh');
  check(
    '超长错误回执压到 8000 字以内并给 ref',
    cappedErr.length < 8_000 && cappedErr.includes('[ref ') && cappedErr.includes('尾标记'),
    `${cappedErr.length} 字符`,
  );
  const shortErrText = '[err E_INPUT] 短错误';
  check('短错误回执原样返回', summarizeIfLong(shortErrText, 'ops_sh') === shortErrText, '');

  // ── P1 回归（B 阶段）─────────────────────────────────────────────────────
  // B1 多段原子编辑 edits[]
  const editsFile = join(root, 'edits.txt');
  writeFileSync(editsFile, 'alpha\nbeta\ngamma\ndelta\n', 'utf8');
  const multi = ops.patch({
    path: editsFile,
    edits: [
      { old: 'alpha', new: 'ALPHA' },
      { old: 'gamma', new: 'GAMMA' },
    ],
  });
  check(
    'patch edits[] 一次改两段且都落盘',
    multi.startsWith('[ok patch]') && multi.includes('2 段替换')
      && readFileSync(editsFile, 'utf8') === 'ALPHA\nbeta\nGAMMA\ndelta\n',
    multi,
  );

  const overlapBefore = readFileSync(editsFile, 'utf8');
  const overlap = ops.patch({
    path: editsFile,
    edits: [
      { old: 'beta\nGAMMA', new: 'X' },
      { old: 'GAMMA\ndelta', new: 'Y' },
    ],
  });
  check(
    'edits 区间重叠 → E_OVERLAP 且零改动',
    overlap.startsWith('[err E_OVERLAP]') && readFileSync(editsFile, 'utf8') === overlapBefore,
    overlap,
  );

  const bothModes = ops.patch({ path: editsFile, old: 'beta', new: 'B', edits: [{ old: 'delta', new: 'D' }] });
  check('edits 与 old/new 同时给 → E_INPUT 且零改动', bothModes.startsWith('[err E_INPUT]') && readFileSync(editsFile, 'utf8') === overlapBefore, bothModes);

  const partialMiss = ops.patch({ path: editsFile, edits: [{ old: 'beta', new: 'B' }, { old: '不存在的一段', new: 'Z' }] });
  check(
    'edits 中有一段找不到 → E_NOTFOUND 且整批不改',
    partialMiss.startsWith('[err E_NOTFOUND]') && partialMiss.includes('edits 第 2 项')
      && readFileSync(editsFile, 'utf8') === overlapBefore,
    partialMiss,
  );

  const badEditItem = ops.patch({ path: editsFile, edits: [{ old: 'beta', new_string: 'B' }] });
  check('edits 项里错传 new_string → E_INPUT', badEditItem.startsWith('[err E_INPUT]') && badEditItem.includes('第 1 项'), badEditItem);

  const delEdits = ops.patch({ path: editsFile, edits: [{ old: 'beta\n', new: '' }] });
  check(
    'edits 里给空串 → 删除并标注',
    delEdits.startsWith('[ok patch]') && delEdits.includes('删除操作') && !readFileSync(editsFile, 'utf8').includes('beta'),
    delEdits,
  );

  const onlyOld = ops.patch({ path: guardFile, old: 'alpha' });
  check('patch 只给 old 不给 new → E_INPUT 且零改动', onlyOld.startsWith('[err E_INPUT]') && readFileSync(guardFile, 'utf8') === guardBefore, onlyOld);

  // B2 kind / includeHidden
  const kindRoot = join(root, 'kindroot');
  mkdirSync(join(kindRoot, 'sub'), { recursive: true });
  writeFileSync(join(kindRoot, 'a.md'), '# a\n', 'utf8');
  writeFileSync(join(kindRoot, 'sub', 'b.md'), '# b\n', 'utf8');
  const dirOnly = ops.find({ pattern: '**/*', path: kindRoot, mode: 'files', kind: 'directory' });
  check(
    'find kind=directory 只列目录',
    hasDirEntry(dirOnly, 'sub') && !hasFileEntry(dirOnly, 'a.md') && !hasFileEntry(dirOnly, `sub${sep}b.md`),
    dirOnly,
  );
  const allKinds = ops.find({ pattern: '**/*', path: kindRoot, mode: 'files', kind: 'all' });
  check(
    'find kind=all 目录与文件都列',
    hasDirEntry(allKinds, 'sub') && hasFileEntry(allKinds, 'a.md') && hasFileEntry(allKinds, `sub${sep}b.md`),
    allKinds,
  );
  const fileOnly = ops.find({ pattern: '**/*', path: kindRoot, mode: 'files' });
  check(
    'find 默认 kind=file 不列目录',
    hasFileEntry(fileOnly, 'a.md') && hasFileEntry(fileOnly, `sub${sep}b.md`) && !hasDirEntry(fileOnly, 'sub'),
    fileOnly,
  );

  const hidDir = join(root, 'hid');
  mkdirSync(hidDir, { recursive: true });
  writeFileSync(join(hidDir, '.secret.md'), 'secret\n', 'utf8');
  writeFileSync(join(hidDir, 'normal.md'), 'normal\n', 'utf8');
  const noHidden = ops.find({ pattern: '*.md', path: hidDir, mode: 'files' });
  check(
    'find 默认跳过隐藏项并说明',
    noHidden.includes('normal.md') && !noHidden.includes('.secret.md') && noHidden.includes('已跳过 1 个点开头'),
    noHidden,
  );
  const withHidden = ops.find({ pattern: '*.md', path: hidDir, mode: 'files', includeHidden: true });
  check('find includeHidden=true 能搜到点开头的文件', withHidden.includes('.secret.md'), withHidden);
  const hiddenContent = ops.find({ pattern: 'secret', path: hidDir, mode: 'content', includeHidden: true });
  check('find content 也认 includeHidden', hiddenContent.includes('.secret.md:1'), hiddenContent);

  // B3 batch 统计 / $$ 转义 / 透传
  const btWrite = join(root, 'bt-write.txt');
  const btTotal = await ops.batch({
    patches: [{ path: btWrite, old: '不存在', new: 'x' }],
    writes: [{ path: btWrite, content: 'ok\n' }],
  });
  check(
    'batch 失败步不再重复计入总步数',
    btTotal.startsWith('[ok batch] 2 步') && btTotal.includes('其中失败 1'),
    btTotal.split('\n')[0],
  );
  const dollarCommand = IS_WIN ? "Write-Output 'literal $$1 end'" : "printf '%s\\n' 'literal $$1 end'";
  const dollar = await ops.batch({ shells: [{ command: dollarCommand }] });
  check(
    'batch 里 $$1 原样保留、不当路径引用',
    dollar.includes('literal $1 end') && !dollar.includes('E_BATCH_REF'),
    dollar,
  );

  const btRev = join(root, 'bt-rev.txt');
  writeFileSync(btRev, 'v1\n', 'utf8');
  const btStale = /revision=([0-9a-f]{12})/.exec(ops.read({ path: btRev, fresh: true }))?.[1] ?? '';
  writeFileSync(btRev, 'changed\n', 'utf8');
  const btCas = await ops.batch({
    patches: [{ path: btRev, old: 'changed', new: 'v2', expectedRevision: btStale }],
  });
  check(
    'batch patches 透传 expectedRevision',
    btCas.includes('E_CONFLICT') && readFileSync(btRev, 'utf8') === 'changed\n',
    btCas,
  );

  const btEdits = join(root, 'bt-edits.txt');
  writeFileSync(btEdits, 'one\ntwo\n', 'utf8');
  const btEditsOut = await ops.batch({
    patches: [{ path: btEdits, edits: [{ old: 'one', new: '1' }, { old: 'two', new: '2' }] }],
  });
  check(
    'batch patches 透传 edits[]',
    btEditsOut.includes('2 段替换') && readFileSync(btEdits, 'utf8') === '1\n2\n',
    btEditsOut,
  );

  // B3 tree 的 Symlink/Junction 标记
  const jTarget = join(root, 'jtarget');
  const jLink = join(root, 'jlink');
  mkdirSync(jTarget, { recursive: true });
  writeFileSync(join(jTarget, 'inner.txt'), 'x\n', 'utf8');
  let linkMade = false;
  let linkSkipReason = '';
  try {
    if (IS_WIN) {
      await execFileAsync('cmd', ['/c', 'mklink', '/J', jLink, jTarget]);
    } else {
      symlinkSync(jTarget, jLink, 'dir');
    }
    linkMade = true;
  } catch (e) {
    linkSkipReason = `本机建不出目录链接：${String(e?.message ?? e).slice(0, 80)}`;
  }
  if (linkMade) {
    const treeOut = ops.tree({ path: root, depth: 1 });
    check(
      `tree 把${IS_WIN ? ' Junction' : '符号链接'}标成 🔗 且不跟进去`,
      treeOut.includes('🔗 jlink') && treeOut.includes('链接 1') && treeOut.includes('不跟进去'),
      treeOut.split('\n').slice(0, 4).join(' | '),
    );
  } else {
    check('tree 把 Junction / Symlink 标成 🔗（本机建不出链接，跳过）', true, linkSkipReason);
  }

  // B3 readMemo 键含 maxBytes
  const memo2 = join(root, 'memo2.txt');
  writeFileSync(memo2, 'a\nb\nc\n', 'utf8');
  ops.read({ path: memo2, maxBytes: 8_000 });
  const memoReread = ops.read({ path: memo2, maxBytes: 400 });
  check('read 换 maxBytes 不会误回 unchanged', !memoReread.startsWith('[ok unchanged]'), memoReread);

  // B4 描述里必须带触发情境（用宿主同一个正则判定）
  const WHEN_HINT = /(当|在).{0,40}(时|后|之前)|when\b|若|如果|一旦|收到.{0,10}(后|时)/;
  const missingWhen = loadDescribe().tools.filter((tool) => !WHEN_HINT.test(tool.description)).map((tool) => tool.name);
  check('11 个工具描述都带触发情境（宿主 WHEN_HINT）', missingWhen.length === 0, missingWhen.join(','));
  const patchDecl = loadDescribe().tools.find((tool) => tool.name === 'ops_patch');
  check(
    'describe.json 声明了 edits[] 且 required 只留 path',
    JSON.stringify(patchDecl.parameters.required) === '["path"]'
      && patchDecl.parameters.properties.edits?.items?.required?.includes('old'),
    JSON.stringify(patchDecl.parameters.required),
  );

  // ── 跨平台引擎层（方案第 2 项）───────────────────────────────────────────
  // 策略矩阵是纯函数，三平台都能在本机跑；真实 POSIX 执行在非 Windows 上才跑。
  const avail = (over = {}) => ({ pwsh: false, powershell: false, bash: false, sh: false, ...over });
  const pickOf = (mode, platform, over = {}) => {
    const r = pickEngine(mode, platform, avail(over));
    if (r.ok) return r.id;
    return `${r.reason}:${(r.ids ?? [r.id]).join('/')}`;
  };

  check('引擎策略：win32 auto 优先 pwsh', pickOf('auto', 'win32', { pwsh: true, powershell: true }) === 'pwsh', pickOf('auto', 'win32', { pwsh: true, powershell: true }));
  check('引擎策略：win32 auto 没 pwsh 回退 5.1', pickOf('auto', 'win32', { powershell: true }) === 'powershell', pickOf('auto', 'win32', { powershell: true }));
  check('引擎策略：win32 auto 不会主动挑 bash', pickOf('auto', 'win32', { bash: true, sh: true }) === 'missing:pwsh/powershell', pickOf('auto', 'win32', { bash: true, sh: true }));
  check('引擎策略：darwin auto 选 bash 且不主动挑 pwsh', pickOf('auto', 'darwin', { pwsh: true, bash: true, sh: true }) === 'bash', pickOf('auto', 'darwin', { pwsh: true, bash: true, sh: true }));
  check('引擎策略：linux auto 没 bash 回退 sh', pickOf('auto', 'linux', { sh: true }) === 'sh', pickOf('auto', 'linux', { sh: true }));
  check('引擎策略：linux auto 都没有时列出候选', pickOf('auto', 'linux', {}) === 'missing:bash/sh', pickOf('auto', 'linux', {}));
  check(
    '引擎策略：非 Windows 上显式 powershell 判为不支持',
    pickOf('powershell', 'linux', { powershell: true }) === 'unsupported-platform:powershell',
    pickOf('powershell', 'linux', { powershell: true }),
  );
  check('引擎策略：Windows 上显式 bash 装了才可用', pickOf('bash', 'win32', { bash: true }) === 'bash' && pickOf('bash', 'win32', {}) === 'missing:bash', pickOf('bash', 'win32', {}));
  check('引擎策略：非 Windows 上显式 pwsh 允许', pickOf('pwsh', 'linux', { pwsh: true }) === 'pwsh', pickOf('pwsh', 'linux', { pwsh: true }));
  check('引擎策略：显式 sh 认 /bin/sh', pickOf('sh', 'darwin', { sh: true }) === 'sh', pickOf('sh', 'darwin', { sh: true }));

  check(
    'locale 兜底：都没设时注入 C.UTF-8',
    (() => { const e = shellEnv({ PATH: '/usr/bin' }); return e.LC_ALL === 'C.UTF-8' && e.LANG === 'C.UTF-8'; })(),
    JSON.stringify(shellEnv({ PATH: '/usr/bin' })),
  );
  check(
    'locale 兜底：已有 LANG 就不动（也不塞 LC_ALL）',
    (() => { const e = shellEnv({ LANG: 'en_US.UTF-8' }); return e.LC_ALL === undefined && e.LANG === 'en_US.UTF-8'; })(),
    JSON.stringify(shellEnv({ LANG: 'en_US.UTF-8' })),
  );
  check(
    'locale 兜底：只有 LC_ALL 也不动',
    (() => { const e = shellEnv({ LC_ALL: 'zh_CN.UTF-8' }); return e.LC_ALL === 'zh_CN.UTF-8' && e.LANG === undefined; })(),
    JSON.stringify(shellEnv({ LC_ALL: 'zh_CN.UTF-8' })),
  );

  check('脚本类型识别：.ps1 才算 PowerShell 脚本', looksPowerShellScript('a.PS1') && looksPowerShellScript('/x/y.ps1') && !looksPowerShellScript('a.sh'), 'looksPowerShellScript');
  check(
    'sh.shell 认 bash / sh 两档',
    resolveLimits({ sh: { shell: 'bash' } }).shShell === 'bash'
      && resolveLimits({ sh: { shell: 'sh' } }).shShell === 'sh'
      && resolveLimits({ sh: { shell: 'PowerShell' } }).shShell === 'powershell'
      && resolveLimits({ sh: { shell: 'zsh' } }).shShell === 'auto',
    JSON.stringify([resolveLimits({ sh: { shell: 'bash' } }).shShell, resolveLimits({ sh: { shell: 'zsh' } }).shShell]),
  );

  // 超时文案必须按平台分开（Windows 说 taskkill，POSIX 说进程组 SIGKILL）
  check(
    '超时文案按平台区分',
    timeoutOut.includes(process.platform === 'win32' ? 'taskkill' : 'SIGKILL'),
    timeoutOut.split('\n')[0],
  );

  // 真跑 bash：Windows 上装了 Git Bash / MSYS 也能跑，没装就明确跳过
  const bashPicked = resolveEngine('bash');
  if ('error' in bashPicked) {
    check(
      `sh.shell=bash 真跑（本机无 bash，跳过${process.platform === 'win32' ? '' : ' —— 平台异常'}）`,
      process.platform === 'win32',
      bashPicked.error.split('\n')[0],
    );
  } else {
    const bashOps = new Ops(() => resolveLimits({ sh: { shell: 'bash' } }));
    const bashOut = await bashOps.sh({ command: "printf '%s' '中文 bash ok'" });
    check(
      'sh.shell=bash 真跑并保住中文',
      bashOut.startsWith('[ok sh]') && bashOut.includes('中文 bash ok') && bashOut.includes('bash'),
      bashOut.slice(0, 240),
    );
    const bashFail = await bashOps.sh({ command: 'exit 3' });
    check('sh.shell=bash 非零退出报真实退出码', bashFail.startsWith('[err E_EXIT]') && bashFail.includes('退出码 3'), bashFail.slice(0, 200));
    const ps1OnBash = await bashOps.sh({ scriptPath: dummyPs1 });
    check(
      'POSIX 引擎跑 .ps1 直接回 E_INPUT 提示换引擎',
      ps1OnBash.startsWith('[err E_INPUT]') && ps1OnBash.includes('需要 PowerShell 引擎'),
      ps1OnBash.slice(0, 200),
    );
  }

  // POSIX 专属：超时必须杀掉整个进程组（孙进程不能再落地）
  if (process.platform !== 'win32') {
    const orphanMarker = join(tmpdir(), `ops-orphan-${process.pid}-${Date.now()}.txt`);
    const orphanRun = await ops.sh({ command: `sleep 3 && printf late > '${orphanMarker}'`, timeoutMs: 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    check(
      'POSIX 超时杀整个进程组，孙进程不再落地',
      orphanRun.startsWith('[err E_TIMEOUT]') && orphanRun.includes('SIGKILL') && !existsSync(orphanMarker),
      `${orphanRun.split('\n')[0]} / marker=${existsSync(orphanMarker)}`,
    );
  } else {
    check('POSIX 超时杀整个进程组（Windows 上跳过，由 CI 的 ubuntu/macos Runner 覆盖）', true, 'skip');
  }

  // ── 显示名与日志前缀（羽羽定名「大肥鱼工具箱」）─────────────────────────
  const pkgMeta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  check(
    '显示名：package.json 与 World label 一致',
    pkgMeta.cortico?.displayName === '大肥鱼工具箱'
      && pkgMeta.cortico?.locales?.zh?.displayName === '大肥鱼工具箱'
      && entry.default.label === '大肥鱼工具箱',
    JSON.stringify({ pkg: pkgMeta.cortico?.displayName, label: entry.default.label }),
  );
  const namedWorld = new OpsWorld({ cfg: {} });
  check(
    '面板「环境提示词」文档标题带新名',
    String(namedWorld.webUi('zh').promptDocs?.[0]?.title ?? '').includes('大肥鱼工具箱'),
    String(namedWorld.webUi('zh').promptDocs?.[0]?.title ?? ''),
  );
  const worldLogs = [];
  const fakeHost = { log: { info: (m) => worldLogs.push(String(m)), warn: (m) => worldLogs.push(String(m)) } };
  await namedWorld.start(fakeHost);
  await namedWorld.stop();
  check(
    '就绪日志用新前缀「大肥鱼工具箱已就绪」',
    worldLogs.some((line) => line.startsWith('大肥鱼工具箱已就绪')),
    worldLogs.join(' | ').slice(0, 240),
  );
  check(
    '日志里不再出现旧前缀「本机操作」',
    !worldLogs.some((line) => line.includes('本机操作')),
    worldLogs.join(' | ').slice(0, 240),
  );

  // ── 跨平台审计补丁（dev15）────────────────────────────────────────────
  // 路径展开：POSIX 的 $VAR / ${VAR} 也要认，未定义时原样保留（别把 $ 字面名吃掉）
  process.env.OPS_SMOKE_DIR = IS_WIN ? 'C:\\ops-smoke' : '/tmp/ops-smoke';
  const expectA = IS_WIN ? 'C:\\ops-smoke\\a' : '/tmp/ops-smoke/a';
  const expectB = IS_WIN ? 'C:\\ops-smoke\\b' : '/tmp/ops-smoke/b';
  check(
    '路径展开认 $VAR / ${VAR}，未定义时原样保留',
    resolvePath('$OPS_SMOKE_DIR/a') === expectA
      && resolvePath('${OPS_SMOKE_DIR}/b') === expectB
      && resolvePath('$OPS_SMOKE_UNSET/c').includes('$OPS_SMOKE_UNSET'),
    `${resolvePath('$OPS_SMOKE_DIR/a')} | ${resolvePath('$OPS_SMOKE_UNSET/c')}`,
  );
  delete process.env.OPS_SMOKE_DIR;

  // BOM：Windows 编辑器最爱加，读的时候要提示，别让模型以为原文多了个怪字符
  const bomFile = join(root, 'bom.txt');
  writeFileSync(bomFile, '\uFEFF带 BOM 的一行\n第二行\n', 'utf8');
  const bomRead = ops.read({ path: bomFile, fresh: true });
  check('read 提示 UTF-8 BOM', bomRead.includes('含 UTF-8 BOM'), bomRead.split('\n')[0]);

  // BOM：展示层剥掉（不然模型会把它抄进 old）；revision 仍按原始字节；patch 用显示出来的文本照样能改
  const bomPatchFile = join(root, 'bom-patch.txt');
  writeFileSync(bomPatchFile, '\uFEFF第一行\n第二行\n', 'utf8');
  const bomReadFull = ops.read({ path: bomPatchFile, fresh: true });
  check(
    'read 展示层去掉 BOM 并说明',
    bomReadFull.includes('含 UTF-8 BOM') && bomReadFull.split('\n').some((line) => line === '1| 第一行'),
    bomReadFull.split('\n').slice(0, 2).join(' / '),
  );
  const plainSameFile = join(root, 'bom-plain.txt');
  writeFileSync(plainSameFile, '第一行\n第二行\n', 'utf8');
  check(
    '有 BOM 与无 BOM 的文件 revision 不同（CAS 语义不变）',
    revOf(bomPatchFile).length === 12 && revOf(bomPatchFile) !== revOf(plainSameFile),
    `${revOf(bomPatchFile)} vs ${revOf(plainSameFile)}`,
  );
  const bomPatchOut = ops.patch({ path: bomPatchFile, old: '第一行\n第二行', new: '改后的第一行\n第二行' });
  check(
    '用去掉 BOM 的 old 能改掉带 BOM 的文件，BOM 保留',
    bomPatchOut.startsWith('[ok patch]')
      && readFileSync(bomPatchFile, 'utf8') === '\uFEFF改后的第一行\n第二行\n',
    `${bomPatchOut.split('\n')[0]} / ${JSON.stringify(readFileSync(bomPatchFile, 'utf8').slice(0, 12))}`,
  );

  // 原子写要保留 POSIX 可执行位（Windows 没有这个位，显式跳过）
  if (!IS_WIN) {
    const execScript = join(root, 'run.sh');
    writeFileSync(execScript, '#!/bin/sh\necho hi\n');
    chmodSync(execScript, 0o755);
    ops.patch({ path: execScript, old: 'echo hi', new: 'echo hi2' });
    const keptMode = statSync(execScript).mode & 0o777;
    check('atomic 写盘保留可执行位 0o755', keptMode === 0o755, keptMode.toString(8));
  } else {
    check('atomic 写盘保留可执行位（Windows 无 POSIX 权限位，跳过）', true, 'skip: Windows 没有 0o755 的概念');
  }

  // ── 安全边界 ───────────────────────────────────────────────────────────
  const deniedTarget = IS_WIN ? 'C:\\Windows\\ops-should-not-write.txt' : '/etc/ops-should-not-write.txt';
  const d1 = ops.write({ path: deniedTarget, content: 'x' });
  check(`write 拒绝写系统目录（${deniedTarget}）`, d1.startsWith('[err E_DENY]'), d1);

  // 系统目录防护：表内容 + 边界（/etc 挡 /etc/passwd，不挡 /etcx；家目录一律放行）
  check(
    'POSIX 系统目录表覆盖 /etc /usr/bin /System /Library 等',
    ['/', '/etc', '/bin', '/usr/bin', '/System', '/Library/LaunchDaemons']
      .every((root) => POSIX_DENIED_ROOTS.includes(root)),
    `${POSIX_DENIED_ROOTS.length} 项：${POSIX_DENIED_ROOTS.join(' ')}`,
  );
  check(
    'POSIX 边界：/etc/passwd 拒、/etcx 放行、家目录与 /usr/local、/opt/homebrew 放行',
    isDeniedWriteTargetOn('/etc/passwd', 'linux') === true
      && isDeniedWriteTargetOn('/etc', 'linux') === true
      && isDeniedWriteTargetOn('/etcx', 'linux') === false
      && isDeniedWriteTargetOn('/usr/bin/node', 'linux') === true
      && isDeniedWriteTargetOn('/usr/local/bin/tool', 'linux') === false
      && isDeniedWriteTargetOn(join(homedir(), 'notes.txt'), 'linux') === false
      && isDeniedWriteTargetOn('/opt/homebrew/bin/tool', 'linux') === false,
    JSON.stringify([
      isDeniedWriteTargetOn('/etc/passwd', 'linux'),
      isDeniedWriteTargetOn('/etcx', 'linux'),
      isDeniedWriteTargetOn(join(homedir(), 'notes.txt'), 'linux'),
    ]),
  );
  check(
    'macOS 边界：/Library/LaunchAgents 拒、路径大小写不敏感、/Users 与 /private/tmp 放行',
    isDeniedWriteTargetOn('/Library/LaunchAgents/a.plist', 'darwin') === true
      && isDeniedWriteTargetOn('/ETC/passwd', 'darwin') === true
      && isDeniedWriteTargetOn('/Users/me/a.txt', 'darwin') === false
      && isDeniedWriteTargetOn('/private/tmp/a.txt', 'darwin') === false,
    JSON.stringify([
      isDeniedWriteTargetOn('/Library/LaunchAgents/a.plist', 'darwin'),
      isDeniedWriteTargetOn('/ETC/passwd', 'darwin'),
    ]),
  );
  check(
    'Windows 边界：System32 拒、WindowsX 放行、用户目录放行',
    isDeniedWriteTargetOn('C:\\Windows\\System32\\x.dll', 'win32') === true
      && isDeniedWriteTargetOn('C:\\WindowsX\\x.txt', 'win32') === false
      && isDeniedWriteTargetOn(join(homedir(), 'a.txt'), 'win32') === false,
    JSON.stringify([
      isDeniedWriteTargetOn('C:\\Windows\\System32\\x.dll', 'win32'),
      isDeniedWriteTargetOn('C:\\WindowsX\\x.txt', 'win32'),
    ]),
  );
} finally {
  // Windows 上刚退出的子进程/杀软可能短暂占着句柄，重试几次再放弃清理。
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch (e) {
    console.warn(`\n[警告] 临时目录清理失败（断言结果不受影响）：${e?.code ?? e}`);
  }
}

if (failures) {
  console.error(`\n${failures} 条断言失败`);
  process.exit(1);
}
console.log('\n全部断言通过');

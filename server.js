import express from 'express';
import http from 'http';
import { WebSocketServer } from 'ws';
import chokidar from 'chokidar';
import path from 'path';
import fs from 'fs';
import cors from 'cors';
import bodyParser from 'body-parser';
import fetch from 'node-fetch';
import simpleGit from 'simple-git';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

// ---- diagnostics ----
process.on('unhandledRejection', (e) => console.error('UNHANDLED REJECTION', e));
process.on('uncaughtException', (e) => console.error('UNCAUGHT EXCEPTION', e));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isProd = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 40000;

const app = express();
app.use(cors());
app.use(bodyParser.json());

// health
app.get('/healthz', (_req, res) => res.json({ ok: true, env: process.env.NODE_ENV || 'development' }));

// ---- repo + git helpers ----
let repoPath = process.env.REPO || process.cwd();
let git = simpleGit({ baseDir: repoPath });

function exists(p){ try { return fs.existsSync(p); } catch { return false; } }
function ensureDir(p){ if (!exists(p)) fs.mkdirSync(p, { recursive: true }); }
function resolveGitDir(repo) {
  const dotgit = path.join(repo, '.git');
  const st = fs.statSync(dotgit);
  if (st.isFile()) {
    const txt = fs.readFileSync(dotgit, 'utf8');
    const m = txt.match(/gitdir:\s*(.*)\s*/i) || txt.match(/gitdir:\s*(.*)/i);
    if (!m) throw new Error('Cannot parse .git file');
    return path.resolve(repo, m[1].trim());
  }
  return dotgit;
}
async function getHead() { try { return (await git.revparse(['HEAD'])).trim(); } catch { return null; } }
async function currentBranch() { try { return (await git.revparse(['--abbrev-ref','HEAD'])).trim(); } catch { return '(detached)'; } }
async function upstreamStatus() {
  try {
    await git.raw(['rev-parse','--abbrev-ref','@{upstream}']);
    const out = await git.raw(['rev-list','--left-right','--count','@{upstream}...HEAD']);
    const [behind, ahead] = out.trim().split('\t').map(n=>parseInt(n,10));
    return { ahead, behind };
  } catch { return null; }
}

let gitdir = exists(path.join(repoPath,'.git')) ? resolveGitDir(repoPath) : null;
let lastHead = null;

// ---- WS broadcast ----
function broadcast(wss, type, payload){
  const msg = JSON.stringify({ type, payload, ts: Date.now() });
  wss.clients.forEach(c => { try { c.send(msg); } catch {} });
}

async function pollHeadMove(wss) {
  const head = await getHead();
  if (head && head !== lastHead) {
    const branch = await currentBranch();
    const up = await upstreamStatus();
    broadcast(wss, 'headMove', { head, branch, upstream: up });

    if (lastHead) {
      const out = await git.raw(['rev-list', `${lastHead}..${head}`, '--reverse']);
      const commits = out.split('\n').filter(Boolean);
      for (const c of commits) {
        const show = await git.raw(['show','--name-status','--format=','-z', c]);
        broadcast(wss, 'commit', { sha: c, files: show.split('\0').filter(Boolean) });
      }
    }
    lastHead = head;
  }
}

// ---- watcher ----
let watcher;
function startWatching(wss) {
  if (!gitdir) return;
  const targets = [
    path.join(gitdir, 'index'),
    path.join(gitdir, 'logs', 'HEAD'),
    path.join(gitdir, 'logs', 'refs', 'heads')
  ].filter(exists);

  if (watcher) { try { watcher.close(); } catch {} }

  watcher = chokidar.watch(targets, {
    ignoreInitial: true,
    usePolling: false,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 }
  });

  watcher.on('all', async (_evt, p) => {
    if (p.endsWith(path.sep + 'index')) {
      const staged = await git.diff(['--cached','--name-status']);
      broadcast(wss, 'index', { staged });
    } else {
      await pollHeadMove(wss);
      const op = {
        merge: exists(path.join(gitdir,'MERGE_HEAD')),
        rebase: exists(path.join(gitdir,'rebase-apply')) || exists(path.join(gitdir,'rebase-merge')),
        cherryPick: exists(path.join(gitdir,'CHERRY_PICK_HEAD')),
        revert: exists(path.join(gitdir,'REVERT_HEAD')),
        bisect: exists(path.join(gitdir,'BISECT_LOG')),
      };
      broadcast(wss, 'opStatus', op);
      try {
        const msg = (await git.raw(['reflog','-1','--pretty=%gs'])).trim();
        if (/stash:/.test(msg)) broadcast(wss, 'stash', { message: msg });
      } catch {}
    }
  });

  setInterval(() => pollHeadMove(wss), 1500);
  console.log('Watching:', targets.map(t=>path.relative(repoPath,t)).join(', '));
}

// ---------- REST API ----------
function ensureRepo(rp){
  if (!exists(path.join(rp,'.git'))) throw new Error(`Not a git repo: ${rp}`);
}

app.post('/api/watch', async (req, res) => {
  try {
    const rp = path.resolve(req.body.repoPath);
    ensureRepo(rp);
    repoPath = rp;
    git = simpleGit({ baseDir: repoPath });
    gitdir = resolveGitDir(repoPath);
    lastHead = await getHead();
    startWatching(wss);
    res.json({ ok: true, repoPath, gitdir, head: lastHead, branch: await currentBranch() });
  } catch (e) {
    res.status(400).json({ ok:false, error: String(e.message || e) });
  }
});

app.get('/api/status', async (_req,res) => {
  res.json({ repoPath, head: await getHead(), branch: await currentBranch(), upstream: await upstreamStatus() });
});

// commits with scope
app.get('/api/commits', async (req,res) => {
  const n = parseInt(req.query.limit || '30',10);
  const scope = (req.query.scope || 'current').toLowerCase();
  try {
    if (scope === 'local') {
      try {
        await git.raw(['rev-parse','@{u}']);
        const out = await git.raw(['log','@{u}..HEAD','--date=iso','-n', String(n),'--pretty=%H%x09%s%x09%ad']);
        const rows = out.split('\n').filter(Boolean).map(line => {
          const [hash, message, date] = line.split('\t');
          return { hash, message, date };
        });
        return res.json({ all: rows });
      } catch {
        const log = await git.log({ maxCount: n });
        return res.json(log);
      }
    }
    if (scope === 'remote') {
      const out = await git.raw(['log','--remotes','--date=iso','-n', String(n),'--pretty=%H%x09%s%x09%ad']);
      const rows = out.split('\n').filter(Boolean).map(line => {
        const [hash, message, date] = line.split('\t');
        return { hash, message, date };
      });
      return res.json({ all: rows });
    }
    const log = await git.log({ maxCount: n });
    return res.json(log);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.get('/api/diff/:sha', async (req,res) => {
  try {
    const diff = await git.diff([`${req.params.sha}^!`, '-U0']);
    res.type('text/plain').send(diff);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.get('/api/diff-staged', async (_req,res) => {
  try {
    const diff = await git.diff(['--cached','-U0']);
    res.type('text/plain').send(diff);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// ---- LLM prompts (short + terse mode) ----
const SYSTEM_PROMPT = `
SYSTEM: Code Review & Patch Assistant
ROLE: Senior reviewer. Be concise, precise, safe.
INPUT: Diff or plain text. Repo: {{REPO_NAME}}. Source: {{SOURCE}}.
FORMAT (review):
## Summary
- one-line bullet
- one-line bullet
- one-line bullet

## Risk
- [low|med|high]

## Findings
| Title | Why it matters | Recommendation | File:Line |
|---|---|---|---|
| short title | 1 short sentence | 1 actionable step | path:line |

## Checks
| Correctness | Tests | Complexity | Readability | Security | Performance |
|---|---|---|---|---|---|
| ✅/⚠️ | ✅/⚠️ | ✅/⚠️ | ✅/⚠️ | ✅/⚠️ | ✅/⚠️ |
PATCH MODE: output a single unified diff only, no prose. Minimal safe changes.
STYLE: No extra text outside the sections. If nothing important: "LGTM".
`;
const TERSE_ADDON = `USE THE EXACT FORMAT ABOVE.`;

// LLM proxy
app.post('/api/llm', async (req,res) => {
  const {
    prompt,
    model = 'qwen2.5-coder:7b-instruct',
    temperature = 0.1,
    source = 'custom',
    repoName = repoPath?.split(path.sep).pop() || 'local-repo',
    mode = 'normal'
  } = req.body || {};

  const sysBase = SYSTEM_PROMPT
      .replace('{{REPO_NAME}}', repoName)
      .replace('{{SOURCE}}', source);
  const sys = mode === 'terse' ? `${sysBase}\n${TERSE_ADDON}` : sysBase;

  const userMsg = mode === 'diff-only'
      ? `Produce a single unified diff that applies cleanly to this input. No prose.\n\n${prompt || ''}`
      : (prompt || 'Say hello');

  try {
    const r = await fetch('http://localhost:3000/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type':'application/json', 'Authorization': 'Bearer lm-studio' },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: mode === 'terse' ? 300 : 1500,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: userMsg }
        ]
      })
    });
    const j = await r.json();
    res.json({ ok:true, text: j?.choices?.[0]?.message?.content || '' });
  } catch (e) {
    res.status(500).json({ ok:false, error: String(e) });
  }
});

// ===================== FIXES API =======================
function parseStubHeader(text) {
  const m = text.match(/Target:\s*([^\n|]+)\s*\|\s*Insert:\s*([^\n*]+)/i);
  const target = m ? m[1].trim() : null;
  const insert = m ? m[2].trim() : 'end';
  const idx = text.indexOf('*/');
  const body = idx >= 0 ? text.slice(idx + 2).trimStart() : text;
  const tMatch = body.match(/^\s*\/\/\s*(.+)$/m);
  const title = tMatch ? tMatch[1].trim() : '';
  return { target, insert, body, title };
}
const fixesDir = () => path.join(repoPath, '.cg-fixes');

function humanizeFileName(stub){
  return stub.replace(/\.[^.]+$/, '').replace(/[_\-]+/g,' ').replace(/\s+/g,' ').trim();
}

app.get('/api/fixes', async (_req,res) => {
  try {
    const dir = fixesDir();
    if (!exists(dir)) return res.json({ items: [] });
    const files = fs.readdirSync(dir).filter(f => fs.statSync(path.join(dir,f)).isFile());
    const items = files.map(f => {
      const full = path.join(dir, f);
      const txt = fs.readFileSync(full,'utf8');
      const meta = parseStubHeader(txt);
      const hint = meta.insert.startsWith('after:')
          ? `after:${meta.insert.slice(6, 46)}${meta.insert.length > 46 ? '…' : ''}`
          : meta.insert;
      const display = `${meta.title || humanizeFileName(f)} → ${meta.target || 'unknown'}  [${hint}]`;
      return { stub: f, target: meta.target || 'unknown', insert: meta.insert, title: meta.title, display };
    });
    res.json({ items });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

function applyOneStub(stubName, doWrite=false, makeBackup=false) {
  const dir = fixesDir();
  const stubPath = path.join(dir, stubName);
  if (!exists(stubPath)) throw new Error(`stub not found: ${stubName}`);
  const stubText = fs.readFileSync(stubPath,'utf8');
  const { target, insert, body } = parseStubHeader(stubText);
  if (!target) throw new Error('missing Target in stub header');

  const targetAbs = path.join(repoPath, target);
  const before = exists(targetAbs) ? fs.readFileSync(targetAbs,'utf8') : '';
  let after = before;

  if (insert?.startsWith('newfile')) {
    after = body;
  } else if (insert?.startsWith('after:')) {
    const re = insert.slice(6);
    try {
      const rx = new RegExp(re, 'm');
      const m = before.match(rx);
      if (m) {
        const pos = (m.index ?? 0) + m[0].length;
        after = before.slice(0, pos) + '\n\n' + body + '\n' + before.slice(pos);
      } else {
        after = before + (before.endsWith('\n') ? '' : '\n') + '\n' + body + '\n';
      }
    } catch {
      after = before + (before.endsWith('\n') ? '' : '\n') + '\n' + body + '\n';
    }
  } else {
    after = before + (before.endsWith('\n') ? '' : '\n') + '\n' + body + '\n';
  }

  if (doWrite) {
    ensureDir(path.dirname(targetAbs));
    if (makeBackup && exists(targetAbs)) fs.writeFileSync(targetAbs + '.bak', before, 'utf8');
    fs.writeFileSync(targetAbs, after, 'utf8');
  }

  return { stub: stubName, target, path: targetAbs, wrote: !!doWrite, before, after };
}

app.post('/api/fixes/apply', async (req,res) => {
  try {
    const { stub, apply=false, backup=false } = req.body || {};
    const result = applyOneStub(stub, !!apply, !!backup);
    res.json({ ok:true, result });
  } catch (e) {
    res.status(400).json({ ok:false, error: String(e.message || e) });
  }
});

app.post('/api/fixes/apply-all', async (req,res) => {
  try {
    const { apply=false, backup=false } = req.body || {};
    const dir = fixesDir();
    if (!exists(dir)) return res.json({ ok:true, results: [] });
    const files = fs.readdirSync(dir).filter(f => fs.statSync(path.join(dir,f)).isFile());
    const results = files.map(f => applyOneStub(f, !!apply, !!backup));
    res.json({ ok:true, results });
  } catch (e) {
    res.status(400).json({ ok:false, error: String(e.message || e) });
  }
});

// ===================== PATCHES (.cg/patches) ============================
function patchesDir() { return path.join(repoPath, '.cg', 'patches'); }
function ensurePatchesDir() { if (!fs.existsSync(patchesDir())) fs.mkdirSync(patchesDir(), { recursive: true }); }
function listPatchFiles() {
  ensurePatchesDir();
  return fs.readdirSync(patchesDir())
      .filter(f => f.toLowerCase().endsWith('.patch'))
      .map(f => {
        const p = path.join(patchesDir(), f);
        const st = fs.statSync(p);
        return { name: f, size: st.size, mtime: st.mtimeMs };
      })
      .sort((a,b) => b.mtime - a.mtime);
}
function validatePatchFile(absPath) {
  try {
    execSync(`git apply --check "${absPath}"`, { cwd: repoPath, stdio: 'pipe' });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.stderr?.toString() || String(e) };
  }
}

app.get('/api/patches', (_req, res) => {
  try { res.json({ ok:true, items: listPatchFiles() }); }
  catch (e) { res.status(500).json({ ok:false, error:String(e) }); }
});

app.get('/api/patches/read', (req, res) => {
  try {
    const name = req.query.name;
    if (!name) return res.status(400).json({ ok:false, error:'missing name' });
    const abs = path.join(patchesDir(), path.basename(name));
    if (!fs.existsSync(abs)) return res.status(404).json({ ok:false, error:'not found' });
    const text = fs.readFileSync(abs, 'utf8');
    const valid = validatePatchFile(abs);
    res.json({ ok:true, name: path.basename(abs), text, valid });
  } catch (e) {
    res.status(500).json({ ok:false, error:String(e) });
  }
});

app.post('/api/patches/apply', (req, res) => {
  try {
    const name = req.body?.name;
    if (!name) return res.status(400).json({ ok:false, error:'missing name' });
    const abs = path.join(patchesDir(), path.basename(name));
    if (!fs.existsSync(abs)) return res.status(404).json({ ok:false, error:'not found' });
    const check = validatePatchFile(abs);
    if (!check.ok) return res.json({ ok:false, applied:false, error: check.error });
    execSync(`git apply "${abs}"`, { cwd: repoPath, stdio: 'pipe' });
    res.json({ ok:true, applied:true });
  } catch (e) {
    res.status(500).json({ ok:false, applied:false, error:String(e) });
  }
});

// ---------- Vite (dev) or static (prod) ----------
let vite;
if (!isProd) {
  const { createServer } = await import('vite');
  vite = await createServer({
    server: { middlewareMode: true },
    appType: 'custom'
  });
  app.use(vite.middlewares);
  // dev HTML fallback
  app.use('*', async (req, res, next) => {
    try {
      const url = req.originalUrl;
      let template = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf-8');
      template = await vite.transformIndexHtml(url, template);
      res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
    } catch (e) { next(e); }
  });
} else {
  app.use(express.static(path.join(__dirname, 'dist')));
  app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'dist', 'index.html')));
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

server.listen(PORT, () => {
  console.log(`Starting server… NODE_ENV=${process.env.NODE_ENV || 'development'} PORT=${PORT}`);
  console.log(`➡  http://localhost:${PORT}  (${isProd ? 'prod' : 'dev'})`);
  if (!gitdir) console.warn('No repo yet. POST /api/watch { repoPath } from the UI.');
});

// Cento local server: serves the app and reads/writes notebook folders. No npm packages.
const http = require('http'), fs = require('fs'), fsp = fs.promises, path = require('path');
const { spawn } = require('child_process');
const PORT = 2010, APP = __dirname, ROOTS_FILE = path.join(APP, 'cento-roots.json');
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const TYPES = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css', '.json':'application/json',
    '.png':'image/png', '.ttf':'font/ttf', '.woff2':'font/woff2' };
const openArg = process.argv.find(a => a.startsWith('--open='));
const openApp = () => openArg && spawn('cmd', ['/c', 'start', '', openArg.slice(7)], { windowsHide: true });

let roots = [];
try { roots = JSON.parse(fs.readFileSync(ROOTS_FILE, 'utf8')); } catch {}
const inside = p => roots.some(r => { const rel = path.relative(r, p); return !rel.startsWith('..') && !path.isAbsolute(rel); });

// Exit once Cento has been closed: each open window holds one /api/alive connection.
let clients = 0, timer = setTimeout(() => process.exit(), 90000);
function alive(req, res) {
    clients++; clearTimeout(timer);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write('retry: 1000\n\n');
    req.on('close', () => { if (!--clients) timer = setTimeout(() => process.exit(), 15000); });
}

async function drives() {
    const all = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(l => l + ':\\');
    return all.filter(d => fs.existsSync(d));
}

async function api(req, res, url) {
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data ?? {})); };
    const op = url.pathname.slice(5), q = url.searchParams;
    if (op === 'alive') return req.headers['sec-fetch-site'] === 'same-origin' ? alive(req, res) : send(403);
    if (req.headers['x-cento'] !== '1') return send(403);      // other websites can't set this header
    if (op === 'ping') return send(200, { cento: true });
    const p = q.get('p') ? path.resolve(q.get('p')) : '';

    if (op === 'browse') {                                     // folder names only, for the picker
        if (!p) return send(200, (await drives()).map(d => ({ name: d, path: d })));
        const list = await fsp.readdir(p, { withFileTypes: true });
        return send(200, list.filter(e => e.isDirectory() && !/^[.$]/.test(e.name)).map(e => ({ name: e.name, path: path.join(p, e.name) })));
    }
    if (op === 'add') {                                        // the user picked this folder
        const dir = q.get('name') ? path.join(p, path.basename(q.get('name'))) : p;
        if (!path.isAbsolute(q.get('p') || '')) return send(400);
        if (q.get('name')) await fsp.mkdir(dir, { recursive: true });   // New Notebook only
        else if (!(await fsp.stat(dir)).isDirectory()) return send(409);  // a mistyped path creates nothing
        if (!roots.includes(dir)) { roots.push(dir); await fsp.writeFile(ROOTS_FILE, JSON.stringify(roots, null, 2)); }
        return send(200, { path: dir });
    }
    if (!p || !inside(p)) return send(403);

    if (op === 'list') return send(200, (await fsp.readdir(p, { withFileTypes: true }))
        .filter(e => e.isFile() || e.isDirectory()).map(e => ({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file' })));
    if (op === 'entry') {                                      // check (and optionally create) a file or folder
        const dir = q.get('kind') === 'directory';
        if (q.get('create')) {
            if (dir) await fsp.mkdir(p, { recursive: true });
            else await (await fsp.open(p, 'a')).close();
        }
        const s = await fsp.stat(p);
        return s.isDirectory() === dir ? send(200) : send(409);
    }
    if (op === 'remove' && req.method === 'POST') {
        if (roots.includes(p)) return send(403);
        if ((await fsp.stat(p)).isDirectory() && !q.get('recursive')) await fsp.rmdir(p);
        else await fsp.rm(p, { recursive: true });
        return send(200);
    }
    if (op === 'file' && req.method === 'GET') {
        const s = await fsp.stat(p);
        const data = await fsp.readFile(p);
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Modified': Math.round(s.mtimeMs) });
        return res.end(data);
    }
    if (op === 'file' && req.method === 'PUT') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        if (!req.complete) return;                             // interrupted: leave the file as it was
        const tmp = p + '.cento-write';
        await fsp.writeFile(tmp, Buffer.concat(chunks));
        await fsp.rename(tmp, p);
        return send(200);
    }
    send(404);
}

http.createServer(async (req, res) => {
    try {
        if (!HOSTS.includes(req.headers.host)) { res.writeHead(403); return res.end(); }
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname.startsWith('/api/')) return await api(req, res, url);
        const file = path.join(APP, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
        if (!file.startsWith(APP + path.sep) || file === ROOTS_FILE) { res.writeHead(403); return res.end(); }
        const data = await fsp.readFile(file);
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(data);
    } catch (e) {
        if (!res.headersSent) res.writeHead(e.code === 'ENOENT' ? 404 : 500);
        res.end();
    }
}).on('error', e => { if (e.code === 'EADDRINUSE') { openApp(); setTimeout(() => process.exit(), 1000); } })
  .listen(PORT, '127.0.0.1', openApp);

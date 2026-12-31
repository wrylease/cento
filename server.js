// Cento local server: serves the app and reads/writes notebook folders. No npm packages.
const http = require('http'), fs = require('fs'), fsp = fs.promises, path = require('path');
const { spawnSync } = require('child_process');
const PORT = 2010, APP = __dirname, SETTINGS_FILE = path.join(APP, 'cento-settings.json');
const HOSTS = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
const TYPES = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css', '.json':'application/json',
    '.png':'image/png', '.ttf':'font/ttf', '.woff2':'font/woff2' };
// The app window. webview is installed once, next to node.exe, for any Node app to share.
let win, view;
function openWindow() {
    const { Application } = require(path.join(path.dirname(process.execPath), 'node_modules', '@webviewjs', 'webview'));
    const app = new Application();
    app.whenReady().then(() => {
        win = app.createBrowserWindow({ title: 'Cento', width: 1200, height: 800 });
        view = win.createWebview({ url: `http://localhost:${PORT}` });
    });
    // Closing the window ends Node, after a moment for any save still being written.
    app.on('application-close-requested', () => { app.exit(); setTimeout(() => process.exit(), 1500); });
}
function focusWindow() { win?.setMinimized?.(false); win?.show?.(); win?.focus?.(); view?.focus?.(); }

// What Windows asked us to open. --link wins, so a crafted link can't smuggle in a --file.
const arg = n => process.argv.find(a => a.startsWith(n))?.slice(n.length);
const link = arg('--link='), file = !link && arg('--file=');
const target = link ? { link } : file ? { file: path.resolve(file) } : null;

// "node server.js --register" adds cento:// and .md to Windows (this user only); --unregister removes them.
if (process.argv.some(a => a === '--register' || a === '--unregister')) {
    const reg = (...a) => spawnSync('reg', [...a, '/f'], { stdio: 'inherit' });
    const C = 'HKCU\\Software\\Classes\\';
    const command = flag => `"${process.env.SystemRoot}\\System32\\conhost.exe" --headless "${process.execPath}" "${__filename}" "${flag}=%1"`;
    if (process.argv.includes('--register')) {
        reg('add', C + 'cento', '/ve', '/d', 'URL:Cento');
        reg('add', C + 'cento', '/v', 'URL Protocol', '/d', '');
        reg('add', C + 'cento\\shell\\open\\command', '/ve', '/d', command('--link'));
        reg('add', C + 'Cento.md', '/ve', '/d', 'Markdown file');
        reg('add', C + 'Cento.md\\Application', '/v', 'ApplicationName', '/d', 'Cento');
        reg('add', C + 'Cento.md\\shell\\open\\command', '/ve', '/d', command('--file'));
        reg('add', C + '.md\\OpenWithProgids', '/v', 'Cento.md', '/d', '');
    } else {
        reg('delete', C + 'cento');
        reg('delete', C + 'Cento.md');
        reg('delete', C + '.md\\OpenWithProgids', '/v', 'Cento.md');
    }
    process.exit();
}

const files = new Set(), windows = new Set(), pending = [];   // opened files; connected app windows
function flush() {
    const win = [...windows].pop();
    if (win) pending.splice(0).forEach(t => win.write(`data: ${JSON.stringify(t)}\n\n`));
}
function accept({ link, file }) {
    if (link?.startsWith('cento://')) pending.push({ link });
    else if (file?.endsWith('.md') && fs.existsSync(file) && fs.statSync(file).isFile()) {
        files.add(path.resolve(file)); pending.push({ file: path.resolve(file) });
    }
    flush();
}

// Shared interface settings and the list of open notebooks.
let settings = { notebooks: null, lastNotebook: null, ui: {} };
try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; }
catch (e) {   // keep a copy of a damaged file, or the next save would replace the notebook list for good
    if (e.code !== 'ENOENT') fs.copyFileSync(SETTINGS_FILE, SETTINGS_FILE.replace('.json', '.damaged.json'));
}
// Folders this run may read and write: the open notebooks, plus any picked since start-up
let roots = (settings.notebooks || []).map(n => n.path).filter(Boolean);
function saveSettings() {
    fs.writeFileSync(SETTINGS_FILE + '.cento-write', JSON.stringify(settings, null, 2));
    fs.renameSync(SETTINGS_FILE + '.cento-write', SETTINGS_FILE);
}
async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks);
}
const inside = p => roots.some(r => { const rel = path.relative(r, p); return !rel.startsWith('..') && !path.isAbsolute(rel); });

// The open window listens here for files and links.
function alive(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write('retry: 1000\n\n');
    windows.add(res); flush();
    req.on('close', () => windows.delete(res));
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
        if (!roots.includes(dir)) roots.push(dir);   // access only: the app decides whether it becomes a notebook
        return send(200, { path: dir });
    }
    if (op === 'open' && req.method === 'POST') { accept(Object.fromEntries(q)); focusWindow(); return send(200); }
    if (op === 'settings') {
        if (req.method !== 'PUT') return send(200, settings);
        const { ui, lastNotebook } = JSON.parse(await readBody(req));   // never the notebook list
        if (ui) settings.ui = { ...settings.ui, ...ui };
        if (lastNotebook) settings.lastNotebook = lastNotebook;
        saveSettings();
        return send(200);
    }
    if (op === 'notebook' && req.method === 'POST') {          // add to, or update, the open notebooks
        if (p && !inside(p)) return send(403);                 // only folders already opened through 'add'
        const list = settings.notebooks ||= [];
        const id = +q.get('id') || Math.max(0, ...list.map(n => n.id)) + 1;
        const rec = { id, name: q.get('name'), ...(p && { path: p }) };
        const i = list.findIndex(n => n.id === id);
        if (i < 0) list.push(rec); else list[i] = rec;
        saveSettings();
        return send(200, { id });
    }
    if (op === 'forget' && req.method === 'POST') {            // Close Notebook: off the list, access withdrawn
        const gone = settings.notebooks?.find(n => n.id === +q.get('id'));
        if (gone) {
            settings.notebooks = settings.notebooks.filter(n => n !== gone);
            roots = roots.filter(r => r !== gone.path || settings.notebooks.some(n => n.path === r));
            saveSettings();
        }
        return send(200);
    }
    if (!p || !(inside(p) || (op === 'file' && files.has(p)))) return send(403);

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
        const data = await readBody(req);
        if (!req.complete) return;                             // interrupted: leave the file as it was
        const tmp = p + '.cento-write';
        await fsp.writeFile(tmp, data);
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
        if (!file.startsWith(APP + path.sep) || /^cento-.*\.json/i.test(path.basename(file))) { res.writeHead(403); return res.end(); }
        const data = await fsp.readFile(file);
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(data);
    } catch (e) {
        if (!res.headersSent) res.writeHead(e.code === 'ENOENT' ? 404 : 500);
        res.end();
    }
}).on('error', async e => {
    if (e.code !== 'EADDRINUSE') return;
    // Already running: pass on any file or link, bring that window forward, and leave
    await fetch(`http://127.0.0.1:${PORT}/api/open?${new URLSearchParams(target || {})}`, { method: 'POST', headers: { 'X-Cento': '1' } }).catch(() => {});
    process.exit();
}).listen(PORT, '127.0.0.1', () => { if (target) accept(target); openWindow(); });

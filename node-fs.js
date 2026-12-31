// Stand-ins for the browser's folder/file handles, backed by server.js.
const NodeFS = {
    on: false,
    _queue: [], _open: null,
    /** Files and links sent by Windows, held until the app is ready for them. */
    listen(fn) { this._open = fn; this._queue.splice(0).forEach(fn); },
    async call(op, params, init = {}) {
        const res = await fetch(`/api/${op}?${new URLSearchParams(params)}`, { ...init, headers: { 'X-Cento': '1' } });
        if (!res.ok) throw new DOMException(res.status === 404 ? 'Not found' : `Server error ${res.status}`, res.status === 404 ? 'NotFoundError' : 'InvalidStateError');
        return res;
    },
    async detect() {
        if (this.on) return true;
        try { this.on = (await (await this.call('ping')).json()).cento === true; } catch {}
        if (this.on) this._alive = new EventSource('/api/alive');   // keeps the server up while Cento is open
        if (this._alive) this._alive.onmessage = e => { const t = JSON.parse(e.data); this._open ? this._open(t) : this._queue.push(t); };
        return this.on;
    },
    join: (dir, name) => dir.replace(/[\\/]+$/, '') + '\\' + name,
    dir(p, name = p.split(/[\\/]/).filter(Boolean).pop()) {
        const child = async (kind, n, opts) => {
            const full = this.join(p, n);
            await this.call('entry', { p: full, kind, ...(opts?.create && { create: 1 }) });
            return kind === 'file' ? this.file(full, n) : this.dir(full, n);
        };
        const entries = async function* () {
            for (const e of await (await NodeFS.call('list', { p })).json())
                yield [e.name, e.kind === 'file' ? NodeFS.file(NodeFS.join(p, e.name), e.name) : NodeFS.dir(NodeFS.join(p, e.name), e.name)];
        };
        return {
            kind: 'directory', name, path: p, entries,
            getDirectoryHandle: (n, o) => child('directory', n, o),
            getFileHandle: (n, o) => child('file', n, o),
            removeEntry: async (n, o) => { await this.call('remove', { p: this.join(p, n), ...(o?.recursive && { recursive: 1 }) }, { method: 'POST' }); },
            queryPermission: async () => 'granted',
            requestPermission: async () => 'granted',
        };
    },
    file(p, name) {
        return {
            kind: 'file', name,
            getFile: async () => {
                const res = await this.call('file', { p });
                return new File([await res.blob()], name, { lastModified: +res.headers.get('X-Modified') });
            },
            createWritable: async () => {
                const parts = [];
                return {
                    write: async d => { parts.push(d); },
                    close: async () => { await this.call('file', { p }, { method: 'PUT', body: new Blob(parts) }); },
                };
            },
        };
    },
};

// Minimal static file server for the e2e suite (no dependencies).
// Serves public/ with the headers from public/_headers, like Cloudflare Pages
// does, so the tests hit the same index.html that ships, under the same
// Content-Security-Policy. /api/* is mocked inside each test with page.route(),
// so here it is just a 404.
//
//   node server.js [port]
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', 'public');
const PORT = Number(process.argv[2] || process.env.PW_PORT || 4173);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

// _headers: a path (or /* for all of them) at the start of a line, then its
// indented "Name: value" lines. Read on every request, so an edit shows at once.
function headersFor(pathname) {
  const headers = {};
  let applies = false;
  for (const line of fs.readFileSync(path.join(ROOT, '_headers'), 'utf8').split('\n')) {
    if (/^\S/.test(line)) applies = line.trim() === '/*' || line.trim() === pathname;
    else if (applies && line.trim()) {
      const [, name, value] = /^\s+([^:]+):\s*(.*)$/.exec(line);
      headers[name] = value;
    }
  }
  return headers;
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end('{"error":"not mocked"}');
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT + path.sep) || file.includes(`${path.sep}node_modules${path.sep}`)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(file, (err, body) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(200, {
      ...headersFor(url.pathname),
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`PearlRate test server on http://127.0.0.1:${PORT} (root ${ROOT})`);
});

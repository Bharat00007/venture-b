const http = require('http');

/**
 * A small stand-in for Cloudflare R2 that speaks enough of the S3 protocol for the real
 * client: PUT, GET and DELETE of objects. Objects are kept in `objects` ("bucket/key").
 * Set `failing` to a function of (method, name) to make requests fail.
 */
async function startFakeR2(port = 0) {
  const fake = { objects: new Map(), failing: null };
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://r2').pathname.slice(1));
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const fail = (status, code) => res.writeHead(status, { 'content-type': 'application/xml' })
        .end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);
      if (!req.headers.authorization) return fail(403, 'AccessDenied');
      if (fake.failing?.(req.method, name)) return fail(403, 'SimulatedFailure');
      if (req.method === 'PUT') {
        fake.objects.set(name, { body: Buffer.concat(chunks), headers: req.headers });
        return res.writeHead(200, { etag: '"x"' }).end();
      }
      if (req.method === 'DELETE') {
        fake.objects.delete(name);
        return res.writeHead(204).end();
      }
      const object = fake.objects.get(name);
      return object ? res.writeHead(200, { 'content-length': object.body.length }).end(object.body) : fail(404, 'NoSuchKey');
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.close = () => server.close();
  return fake;
}

module.exports = { startFakeR2 };

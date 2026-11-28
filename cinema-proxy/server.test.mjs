import assert from "node:assert/strict";
import test from "node:test";
import { createProxyServer, rewriteM3u8Playlist } from "./server.mjs";

async function withProxy(fetchImpl, fn) {
  const server = createProxyServer({ fetchImpl });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await fn(origin);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("rewriteM3u8Playlist rewrites relative, root-relative, protocol-relative, and absolute segment URLs", () => {
  const input = [
    "\uFEFF#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-TARGETDURATION:1",
    "#EXTINF:1.000000,",
    "stream-9t57NfgOR-2918.ts",
    "#EXTINF:1.000000,",
    "/hls/other/stream-2919.ts?token=a&b=1",
    "#EXTINF:1.000000,",
    "//cdn.example.net/live/stream-2920.ts",
    "#EXTINF:1.000000,",
    "https://edge.example.org/segments/stream-2921.ts",
  ].join("\r\n");

  const output = rewriteM3u8Playlist(input, "https://live.madhammer.club/hls/0/stream.m3u8");
  const lines = output.split("\r\n");

  assert.equal(lines[0], "#EXTM3U");
  assert.equal(
    lines[4],
    "/media-proxy?url=" + encodeURIComponent("https://live.madhammer.club/hls/0/stream-9t57NfgOR-2918.ts")
  );
  assert.equal(
    lines[6],
    "/media-proxy?url=" + encodeURIComponent("https://live.madhammer.club/hls/other/stream-2919.ts?token=a&b=1")
  );
  assert.equal(
    lines[8],
    "/media-proxy?url=" + encodeURIComponent("https://cdn.example.net/live/stream-2920.ts")
  );
  assert.equal(
    lines[10],
    "/media-proxy?url=" + encodeURIComponent("https://edge.example.org/segments/stream-2921.ts")
  );
});

test("rewriteM3u8Playlist rewrites URI and SERVER-URI tag attributes while preserving non-HTTP(S) schemes and non-URI quotes", () => {
  const input = [
    "#EXTM3U",
    '#EXT-X-CONTENT-STEERING:SERVER-URI="/steer?id=1,2",PATHWAY-ID="A"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Audio, URI=test",URI="audio/en.m3u8"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=120000,URI="iframes/index.m3u8"',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/stream.key?a=1,b=2",IV=0x01',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key-id"',
    '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"',
    '#EXT-X-PART:DURATION=0.5,URI="part1.m4s"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
    "720p/stream.m3u8",
  ].join("\n");

  const output = rewriteM3u8Playlist(input, "https://stream.example.com/master.m3u8");
  const lines = output.split("\n");

  assert.equal(
    lines[1],
    `#EXT-X-CONTENT-STEERING:SERVER-URI="/media-proxy?url=${encodeURIComponent("https://stream.example.com/steer?id=1,2")}",PATHWAY-ID="A"`
  );
  assert.equal(
    lines[2],
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Audio, URI=test",URI="/media-proxy?url=${encodeURIComponent("https://stream.example.com/audio/en.m3u8")}"`
  );
  assert.equal(
    lines[3],
    `#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=120000,URI="/media-proxy?url=${encodeURIComponent("https://stream.example.com/iframes/index.m3u8")}"`
  );
  assert.equal(
    lines[4],
    `#EXT-X-MAP:URI="/media-proxy?url=${encodeURIComponent("https://stream.example.com/init.mp4")}",BYTERANGE="720@0"`
  );
  assert.equal(
    lines[5],
    `#EXT-X-KEY:METHOD=AES-128,URI="/media-proxy?url=${encodeURIComponent("https://stream.example.com/keys/stream.key?a=1,b=2")}",IV=0x01`
  );
  assert.equal(lines[6], '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key-id"');
  assert.equal(lines[7], '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"');
  assert.equal(
    lines[8],
    `#EXT-X-PART:DURATION=0.5,URI="/media-proxy?url=${encodeURIComponent("https://stream.example.com/part1.m4s")}"`
  );
  assert.equal(
    lines[10],
    `/media-proxy?url=${encodeURIComponent("https://stream.example.com/720p/stream.m3u8")}`
  );
});

test("proxy resolves playlists against post-redirect URL and updates Content-Length / ETag", async () => {
  const fetchImpl = async (url, init) => {
    const href = url.toString();
    if (href === "https://entry.example.com/live.m3u8") {
      return new Response(null, {
        status: 302,
        headers: { location: "https://cdn.example.com/v2/hls/stream.m3u8" },
      });
    }
    if (href === "https://cdn.example.com/v2/hls/stream.m3u8") {
      const playlist = "#EXTM3U\n#EXTINF:1.0,\nseg-0.ts\n";
      return new Response(init.method === "HEAD" ? null : playlist, {
        status: 200,
        headers: {
          "content-type": "application/vnd.apple.mpegurl",
          "content-length": String(Buffer.byteLength(playlist)),
          etag: '"raw-etag"',
          "cache-control": "no-cache",
        },
      });
    }
    throw new Error(`Unexpected upstream URL: ${href}`);
  };

  await withProxy(fetchImpl, async (origin) => {
    const targetQuery = encodeURIComponent("https://entry.example.com/live.m3u8");
    const getRes = await fetch(`${origin}/media-proxy?url=${targetQuery}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(getRes.headers.get("cache-control"), "no-cache");
    assert.equal(getRes.headers.get("etag"), null);

    const body = await getRes.text();
    const expected = `#EXTM3U\n#EXTINF:1.0,\n/media-proxy?url=${encodeURIComponent("https://cdn.example.com/v2/hls/seg-0.ts")}\n`;
    assert.equal(body, expected);
    assert.equal(getRes.headers.get("content-length"), String(Buffer.byteLength(expected)));

    const headRes = await fetch(`${origin}/media-proxy?url=${targetQuery}`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), null);
    assert.equal(headRes.headers.get("etag"), null);
  });
});

test("proxy detects extensionless HLS playlists served as text/plain and streams non-HLS payloads untouched", async () => {
  const binaryBytes = new Uint8Array(2048).fill(0x47);
  const fetchImpl = async (url) => {
    const href = url.toString();
    if (href === "https://stream.example.com/manifest?id=1") {
      return new Response("#EXTM3U\n#EXTINF:2.0,\nchunk-1.ts\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (href === "https://stream.example.com/blob") {
      return new Response(binaryBytes, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(binaryBytes.byteLength),
          etag: '"bin-etag"',
        },
      });
    }
    throw new Error(`Unexpected upstream URL: ${href}`);
  };

  await withProxy(fetchImpl, async (origin) => {
    const hlsRes = await fetch(`${origin}/media-proxy?url=${encodeURIComponent("https://stream.example.com/manifest?id=1")}`);
    assert.equal(hlsRes.status, 200);
    assert.equal(hlsRes.headers.get("content-type"), "application/vnd.apple.mpegurl; charset=utf-8");
    assert.equal(
      await hlsRes.text(),
      `#EXTM3U\n#EXTINF:2.0,\n/media-proxy?url=${encodeURIComponent("https://stream.example.com/chunk-1.ts")}\n`
    );

    const binRes = await fetch(`${origin}/media-proxy?url=${encodeURIComponent("https://stream.example.com/blob")}`);
    assert.equal(binRes.status, 200);
    assert.equal(binRes.headers.get("etag"), '"bin-etag"');
    const received = new Uint8Array(await binRes.arrayBuffer());
    assert.equal(received.byteLength, binaryBytes.byteLength);
    assert.deepEqual(received, binaryBytes);
  });
});

test("proxy passes non-EXTM3U .m3u8 responses through untouched and handles chunked extensionless playlists", async () => {
  const htmlFallback = "<!doctype html><html><body>Not a playlist</body></html>";
  const fetchImpl = async (url) => {
    const href = url.toString();
    if (href === "https://stream.example.com/fake.m3u8") {
      return new Response(htmlFallback, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-length": String(Buffer.byteLength(htmlFallback)),
        },
      });
    }
    if (href === "https://stream.example.com/chunked") {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("#E"));
          controller.enqueue(encoder.encode("XTM3U\n#EXTINF:1.0,\npart-1.ts\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }
    throw new Error(`Unexpected upstream URL: ${href}`);
  };

  await withProxy(fetchImpl, async (origin) => {
    const fakeRes = await fetch(`${origin}/media-proxy?url=${encodeURIComponent("https://stream.example.com/fake.m3u8")}`);
    assert.equal(fakeRes.status, 200);
    assert.equal(fakeRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await fakeRes.text(), htmlFallback);

    const chunkedRes = await fetch(`${origin}/media-proxy?url=${encodeURIComponent("https://stream.example.com/chunked")}`);
    assert.equal(chunkedRes.status, 200);
    assert.equal(chunkedRes.headers.get("content-type"), "application/vnd.apple.mpegurl; charset=utf-8");
    assert.equal(
      await chunkedRes.text(),
      `#EXTM3U\n#EXTINF:1.0,\n/media-proxy?url=${encodeURIComponent("https://stream.example.com/part-1.ts")}\n`
    );
  });
});

test("proxy rejects oversized playlists and keeps SSRF protections active", async () => {
  const bigPlaylist = `#EXTM3U\n${"#EXTINF:1.0,\nseg.ts\n".repeat(300)}`;
  const server = createProxyServer({
    maxBytes: 256,
    fetchImpl: async () => new Response(bigPlaylist, {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const largeRes = await fetch(`http://127.0.0.1:${port}/media-proxy?url=${encodeURIComponent("https://example.com/big.m3u8")}`);
    assert.equal(largeRes.status, 502);

    const ssrfRes = await fetch(`http://127.0.0.1:${port}/media-proxy?url=${encodeURIComponent("http://127.0.0.1:8080/secret.ts")}`);
    assert.equal(ssrfRes.status, 400);

    const badRouteRes = await fetch(`http://127.0.0.1:${port}/media-proxy-other?url=${encodeURIComponent("https://example.com/a.ts")}`);
    assert.equal(badRouteRes.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

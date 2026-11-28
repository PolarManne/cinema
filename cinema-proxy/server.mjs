import http from "node:http";
import net from "node:net";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const defaultHost = process.env.HOST || "127.0.0.1";
const defaultPort = Number(process.env.PORT || 8090);
const proxyRoute = "/media-proxy";
const maxRedirects = 5;
const timeoutMs = 30_000;
const maxPlaylistBytes = 4 * 1024 * 1024;
const extM3uTag = "#EXTM3U";
const requestHeaders = ["accept", "accept-language", "range", "if-none-match", "if-modified-since", "if-range"];
const responseHeaders = ["accept-ranges", "cache-control", "content-length", "content-range", "content-type", "etag", "last-modified"];
const hlsContentTypes = new Set([
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
  "audio/x-mpegurl",
]);
const sniffableContentTypes = new Set([
  "",
  "text/plain",
  "application/octet-stream",
]);

export function isPrivateHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/u, "");
  if (!host || !host.includes(".") || host === "localhost" || host.endsWith(".local") ||
      host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".lan")) return true;
  const version = net.isIP(host);
  if (version === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (version === 6) return host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:");
  return false;
}

export function publicUrl(value) {
  let url;
  try { url = new URL(String(value || "")); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      isPrivateHostname(url.hostname)) return null;
  return url;
}

function upstreamHeaders(request) {
  const headers = { "accept-encoding": "identity" };
  for (const name of requestHeaders) {
    if (request.headers[name]) headers[name] = request.headers[name];
  }
  return headers;
}

function parseMimeType(contentTypeHeader) {
  return String(contentTypeHeader || "").split(";")[0].trim().toLowerCase();
}

export function classifyPlaylistCandidate(target, contentTypeHeader) {
  const mime = parseMimeType(contentTypeHeader);
  if (hlsContentTypes.has(mime)) return "definite";

  if (target.pathname.toLowerCase().endsWith(".m3u8")) {
    if (mime.startsWith("video/") || mime.startsWith("image/") || mime.startsWith("audio/")) {
      return null;
    }
    return "definite";
  }

  if (sniffableContentTypes.has(mime)) return "sniff";
  return null;
}

export function isExtM3uText(text) {
  return String(text || "").replace(/^\uFEFF/, "").trimStart().startsWith(extM3uTag);
}

function rewritePlaylistUri(rawUri, baseUrl, proxyPath = proxyRoute) {
  const trimmed = rawUri.trim();
  if (!trimmed) return rawUri;

  // Keep inline/DRM URIs (such as data: or skd:) unproxied.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch && !["http", "https"].includes(schemeMatch[1].toLowerCase())) {
    return rawUri;
  }

  let resolved;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return rawUri;
  }

  if (!["http:", "https:"].includes(resolved.protocol)) {
    return rawUri;
  }

  return `${proxyPath}?url=${encodeURIComponent(resolved.href)}`;
}

function rewriteTagAttributes(line, baseUrl, proxyPath = proxyRoute) {
  const colonIndex = line.indexOf(":");
  if (colonIndex === -1) return line;

  const prefix = line.slice(0, colonIndex + 1);
  const attrs = line.slice(colonIndex + 1);
  let output = "";
  let index = 0;

  while (index < attrs.length) {
    const eqIndex = attrs.indexOf("=", index);
    if (eqIndex === -1) {
      output += attrs.slice(index);
      break;
    }

    const rawKey = attrs.slice(index, eqIndex);
    const key = rawKey.trim().toUpperCase();
    let valueStart = eqIndex + 1;
    while (valueStart < attrs.length && (attrs[valueStart] === " " || attrs[valueStart] === "\t")) {
      valueStart += 1;
    }

    let valueEnd = valueStart;
    if (attrs[valueStart] === '"') {
      const closingQuote = attrs.indexOf('"', valueStart + 1);
      valueEnd = closingQuote === -1 ? attrs.length : closingQuote + 1;
    } else {
      const commaIndex = attrs.indexOf(",", valueStart);
      valueEnd = commaIndex === -1 ? attrs.length : commaIndex;
    }

    const rawValue = attrs.slice(valueStart, valueEnd);
    const shouldRewrite = (key === "URI" || key === "SERVER-URI") &&
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"');

    output += attrs.slice(index, valueStart);
    if (shouldRewrite) {
      const rewritten = rewritePlaylistUri(rawValue.slice(1, -1), baseUrl, proxyPath);
      output += `"${rewritten}"`;
    } else {
      output += rawValue;
    }

    if (valueEnd < attrs.length && attrs[valueEnd] === ",") {
      output += ",";
      index = valueEnd + 1;
    } else {
      index = valueEnd;
    }
  }

  return prefix + output;
}

export function rewriteM3u8Playlist(playlistText, baseUrl, proxyPath = proxyRoute) {
  const withoutBom = String(playlistText || "").replace(/^\uFEFF/, "");
  const eol = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const lines = withoutBom.split(/\r?\n/);

  return lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      return trimmed.toUpperCase().startsWith("#EXT-X-")
        ? rewriteTagAttributes(line, baseUrl, proxyPath)
        : line;
    }
    return rewritePlaylistUri(trimmed, baseUrl, proxyPath);
  }).join(eol);
}

class PlaylistTooLargeError extends Error {
  constructor() {
    super("Playlist exceeds maximum supported size");
    this.name = "PlaylistTooLargeError";
  }
}

function sniffPrefixState(buffer) {
  const sample = buffer.subarray(0, 64).toString("utf8").replace(/^\uFEFF/, "").trimStart();
  if (sample.length === 0) return "need-more";
  if (sample.length < extM3uTag.length) {
    return extM3uTag.startsWith(sample) ? "need-more" : "not-playlist";
  }
  return sample.startsWith(extM3uTag) ? "playlist" : "not-playlist";
}

async function readCandidateBody(body, candidateMode, maxBytes = maxPlaylistBytes) {
  const reader = body.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;

    totalBytes += value.byteLength;
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));

    if (candidateMode === "sniff") {
      const state = sniffPrefixState(Buffer.concat(chunks));
      if (state === "not-playlist" || (state === "need-more" && totalBytes > 1024)) {
        return { isPlaylist: false, prefixChunks: chunks, reader };
      }
      if (state === "playlist") {
        candidateMode = "definite";
      }
    }

    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new PlaylistTooLargeError();
    }
  }

  const buffer = Buffer.concat(chunks);
  if (candidateMode === "sniff" && sniffPrefixState(buffer) !== "playlist") {
    return { isPlaylist: false, buffer };
  }
  return { isPlaylist: true, buffer };
}

function copyUpstreamHeaders(response, upstreamHeadersObj, { omitLengthAndEtag = false, contentTypeOverride = null } = {}) {
  for (const name of responseHeaders) {
    if (omitLengthAndEtag && (name === "content-length" || name === "etag")) continue;
    if (contentTypeOverride && name === "content-type") continue;
    const value = upstreamHeadersObj.get(name);
    if (value) response.setHeader(name, value);
  }
  if (contentTypeOverride) {
    response.setHeader("Content-Type", contentTypeOverride);
  }
}

async function writeReaderRemaining(response, reader) {
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      response.write(value);
    }
  }
}

export function createProxyHandler({ fetchImpl = fetch, maxBytes = maxPlaylistBytes, requestTimeoutMs = timeoutMs } = {}) {
  return async function handle(request, response) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" });
      response.end("Method not allowed");
      return;
    }

    const requestUrl = new URL(request.url, "http://localhost");
    let target = publicUrl(requestUrl.searchParams.get("url"));
    if (!target) {
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("A public HTTP(S) url query parameter is required");
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    const onClose = () => {
      if (!response.writableFinished) controller.abort();
    };
    response.on("close", onClose);

    try {
      let upstream;
      for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
        upstream = await fetchImpl(target, {
          method: request.method,
          headers: upstreamHeaders(request),
          redirect: "manual",
          signal: controller.signal,
        });
        if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
        const location = upstream.headers.get("location");
        target = publicUrl(location ? new URL(location, target).href : "");
        if (!target || redirects === maxRedirects) {
          response.writeHead(502);
          response.end("The media redirect target is not allowed");
          return;
        }
      }

      response.statusCode = upstream.status;
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader("Access-Control-Expose-Headers", responseHeaders.join(", "));
      response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

      const candidateMode = classifyPlaylistCandidate(target, upstream.headers.get("content-type"));

      if (request.method === "HEAD" || !upstream.body) {
        copyUpstreamHeaders(response, upstream.headers, {
          omitLengthAndEtag: candidateMode === "definite",
        });
        response.end();
        return;
      }

      if (upstream.status === 200 && candidateMode) {
        const result = await readCandidateBody(upstream.body, candidateMode, maxBytes);

        if (result.isPlaylist) {
          const rawText = result.buffer.toString("utf8");
          if (isExtM3uText(rawText)) {
            const rewritten = rewriteM3u8Playlist(rawText, target, requestUrl.pathname);
            const outBuffer = Buffer.from(rewritten, "utf8");
            const upstreamMime = parseMimeType(upstream.headers.get("content-type"));
            const contentTypeOverride = hlsContentTypes.has(upstreamMime)
              ? null
              : "application/vnd.apple.mpegurl; charset=utf-8";

            copyUpstreamHeaders(response, upstream.headers, {
              omitLengthAndEtag: true,
              contentTypeOverride,
            });
            response.setHeader("Content-Length", String(outBuffer.byteLength));
            response.end(outBuffer);
            return;
          }

          copyUpstreamHeaders(response, upstream.headers, { omitLengthAndEtag: true });
          response.setHeader("Content-Length", String(result.buffer.byteLength));
          response.end(result.buffer);
          return;
        }

        copyUpstreamHeaders(response, upstream.headers);
        if (result.buffer) {
          response.end(result.buffer);
          return;
        }
        for (const chunk of result.prefixChunks) response.write(chunk);
        await writeReaderRemaining(response, result.reader);
        response.end();
        return;
      }

      copyUpstreamHeaders(response, upstream.headers);
      for await (const chunk of upstream.body) response.write(chunk);
      response.end();
    } catch (error) {
      if (!response.headersSent) {
        const status = error.name === "AbortError" ? 504 : 502;
        const message = error.name === "AbortError"
          ? "Media request timed out"
          : error instanceof PlaylistTooLargeError
            ? error.message
            : "Media request failed";
        response.writeHead(status);
        response.end(message);
      } else {
        response.destroy();
      }
    } finally {
      clearTimeout(timeout);
      response.off("close", onClose);
    }
  };
}

export function createProxyServer(options = {}) {
  const handle = createProxyHandler(options);
  return http.createServer((request, response) => {
    let pathname = "";
    try {
      pathname = new URL(request.url || "", "http://localhost").pathname;
    } catch {
      pathname = "";
    }
    if (pathname !== proxyRoute) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }
    handle(request, response);
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  createProxyServer().listen(defaultPort, defaultHost, () => {
    console.log(`Cinema media proxy listening on ${defaultHost}:${defaultPort}`);
  });
}

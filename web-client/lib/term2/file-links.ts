export type SessionFileContent =
  | {
      readonly kind: 'text';
      readonly path: string;
      readonly name: string;
      readonly mimeType: string;
      readonly size: number;
      readonly truncated: boolean;
      readonly content: string;
    }
  | {
      readonly kind: 'image';
      readonly path: string;
      readonly name: string;
      readonly mimeType: string;
      readonly size: number;
      readonly encoding: 'base64';
      readonly content: string;
    }
  | {
      readonly kind: 'binary' | 'too_large';
      readonly path: string;
      readonly name: string;
      readonly mimeType: string;
      readonly size: number;
    };

export type ParsedLocalFileLink = {
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
};

const URI_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HASH_LINE_RANGE = /^L(\d+)(?:-L?(\d+))?$/i;
const COLON_LINE_SUFFIX = /:(\d+)(?::\d+|-(\d+))?$/;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Classifies a markdown link `href` (or image `src`) as a local workspace file link.
 * Returns `null` for external URLs (`http:`, `https:`, `mailto:`, etc.), protocol-relative
 * URLs (`//...`), and in-page anchors (`#...`).
 */
export function parseLocalFileLink(rawHref: string | undefined): ParsedLocalFileLink | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null;

  let working = trimmed;
  if (/^file:\/\//i.test(working)) {
    // Strip `file://` and optional `localhost` host.
    working = working.replace(/^file:\/\/(?:localhost)?/i, '');
    if (!working) return null;
  } else if (URI_SCHEME.test(working)) {
    // Allow Windows drive letters like `C:/...` or `C:\...`, reject all other URI schemes.
    if (!/^[a-zA-Z]:[\\/]/.test(working)) return null;
  }

  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  const hashIndex = working.indexOf('#');
  if (hashIndex !== -1) {
    const hash = working.slice(hashIndex + 1);
    working = working.slice(0, hashIndex);
    const lineMatch = HASH_LINE_RANGE.exec(hash);
    if (lineMatch) {
      const start = Number.parseInt(lineMatch[1], 10);
      const end = lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : start;
      if (Number.isSafeInteger(start) && start > 0) {
        lineStart = start;
        lineEnd = Number.isSafeInteger(end) && end >= start ? end : start;
      }
    }
  }

  const queryIndex = working.indexOf('?');
  if (queryIndex !== -1) {
    working = working.slice(0, queryIndex);
  }

  if (lineStart === undefined) {
    const colonMatch = COLON_LINE_SUFFIX.exec(working);
    if (colonMatch) {
      const start = Number.parseInt(colonMatch[1], 10);
      const end = colonMatch[2] ? Number.parseInt(colonMatch[2], 10) : start;
      if (Number.isSafeInteger(start) && start > 0) {
        lineStart = start;
        lineEnd = Number.isSafeInteger(end) && end >= start ? end : start;
        working = working.slice(0, colonMatch.index);
      }
    }
  }

  const decoded = safeDecode(working).trim();
  if (!decoded) return null;

  return {
    path: decoded,
    ...(lineStart !== undefined ? { lineStart, lineEnd: lineEnd ?? lineStart } : {}),
  };
}

/** BFF URL that serves the raw file content (for `<img src>` and "Open in new tab"). */
export function sessionFileRawUrl(sessionId: string, filePath: string): string {
  return `/api/agent/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(filePath)}&raw=1`;
}

const HLJS_LANG_BY_EXT: Readonly<Record<string, string>> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  mdx: 'markdown',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  sql: 'sql',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
};

export function languageForFilePath(filePath: string): string | undefined {
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return HLJS_LANG_BY_EXT[base.slice(dot + 1)];
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseSessionFileContent(value: unknown, fallbackPath: string): SessionFileContent {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const path = typeof input.path === 'string' ? input.path : fallbackPath;
  const name = typeof input.name === 'string' ? input.name : fallbackPath.split(/[\\/]/).pop() || fallbackPath;
  const mimeType = typeof input.mimeType === 'string' ? input.mimeType : 'application/octet-stream';
  const size = typeof input.size === 'number' && Number.isFinite(input.size) ? input.size : 0;
  if (input.kind === 'image' && input.encoding === 'base64' && typeof input.content === 'string') {
    return { kind: 'image', path, name, mimeType, size, encoding: 'base64', content: input.content };
  }
  if (input.kind === 'text' && typeof input.content === 'string') {
    return { kind: 'text', path, name, mimeType, size, truncated: input.truncated === true, content: input.content };
  }
  if (input.kind === 'too_large') return { kind: 'too_large', path, name, mimeType, size };
  return { kind: 'binary', path, name, mimeType, size };
}

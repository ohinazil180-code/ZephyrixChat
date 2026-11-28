import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Express, Request } from 'express';
import multer from 'multer';
import { requireAuth, type AuthRequest } from './auth.ts';
import { getDataDir } from './db.ts';
import { getRedisClient, redisNamespaceKey } from './redis.ts';
import {
  assertMediaStorageConfiguration,
  createMediaUploadForm,
  getRemoteMediaObject,
  headRemoteMediaObject,
  isRemoteMediaStorageEnabled,
  putRemoteMediaObject,
} from './storage.ts';
import { asyncRoute, sendApiError } from './security.ts';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB

const ALLOWED_MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/x-markdown': '.md',
  'application/json': '.json',
  'text/csv': '.csv',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

const EXT_TO_CANONICAL_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const INLINE_PREVIEWABLE_DOC_MIMES = new Set([
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
]);

const SAFE_FILENAME_RE = /^[a-f0-9-]{36}\.[a-z0-9]{1,8}$/i;

export function getUploadsDir(): string {
  const configured = process.env.UPLOADS_DIR?.trim();
  const dir = configured ? path.resolve(configured) : path.join(getDataDir(), 'uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function classifyMediaKind(mimeType: string, requestedKind?: string): 'image' | 'video' | 'voice' | 'document' {
  if (requestedKind === 'voice' && mimeType.startsWith('audio/')) return 'voice';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'voice';
  return 'document';
}

function resolveUploadMimeAndExt(rawMime: string, originalName: string): { mimeType: string; ext: string } | null {
  const originalExt = path.extname(originalName || '').toLowerCase();
  // Normalize browsers that report .md, .log, .csv, or .json as application/octet-stream
  if (
    (rawMime === 'application/octet-stream' || !rawMime) &&
    ['.md', '.txt', '.log', '.json', '.csv'].includes(originalExt)
  ) {
    return {
      mimeType: EXT_TO_CANONICAL_MIME[originalExt] || 'text/plain',
      ext: originalExt === '.log' ? '.txt' : originalExt,
    };
  }

  const mappedExt = ALLOWED_MIME_EXTENSIONS[rawMime];
  if (!mappedExt) return null;
  const canonicalMime = rawMime === 'text/x-markdown' ? 'text/markdown' : rawMime;
  return { mimeType: canonicalMime, ext: mappedExt };
}

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

interface UploadMetadata {
  originalName: string;
  mimeType: string;
  ext: string;
  sizeBytes: number;
  durationMs: number;
  kind: 'image' | 'video' | 'voice' | 'document';
}

interface PendingUpload extends UploadMetadata {
  userId: string;
  storageKey: string;
}

function parseUploadMetadata(
  body: unknown,
  rawName: string,
  rawMime: string,
  sizeBytes: number
): { value: UploadMetadata } | { error: { status: number; code: string; message: string } } {
  const bodyRecord = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const normalizedName = path.basename(String(rawName || 'file').replace(/\\/g, '/')).slice(0, 180);
  const resolved = resolveUploadMimeAndExt(rawMime, normalizedName);
  if (!resolved) {
    return {
      error: {
        status: 415,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: `File type "${rawMime}" is not supported.`,
      },
    };
  }
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_UPLOAD_BYTES) {
    return { error: { status: 413, code: 'FILE_TOO_LARGE', message: 'Maximum allowed file size is 25 MB.' } };
  }

  const durationRaw = Number(bodyRecord.durationMs || 0);
  const durationMs = Number.isFinite(durationRaw) && durationRaw >= 0 ? Math.min(durationRaw, 3_600_000) : 0;
  const requestedKind = bodyRecord.kind === 'voice' ? 'voice' : undefined;
  return {
    value: {
      originalName: normalizedName || `file${resolved.ext}`,
      mimeType: resolved.mimeType,
      ext: resolved.ext,
      sizeBytes,
      durationMs,
      kind: classifyMediaKind(resolved.mimeType, requestedKind),
    },
  };
}

function setMediaResponseHeaders(req: Request, res: import('express').Response, filename: string, mimeType: string): void {
  const wantsInline = req.query.inline === '1' || req.query.inline === 'true';
  res.setHeader('Content-Type', mimeType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

  const isMediaStream = mimeType.startsWith('image/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/');
  if (isMediaStream) return;

  if (wantsInline && INLINE_PREVIEWABLE_DOC_MIMES.has(mimeType)) {
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    if (mimeType !== 'application/pdf') res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  } else {
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }
}

function isSafeOwnerId(ownerId: string): boolean {
  return /^[a-f0-9-]{36}$/i.test(ownerId);
}

export function registerMediaRoutes(app: Express): void {
  assertMediaStorageConfiguration();
  const remoteStorage = isRemoteMediaStorageEnabled();
  const uploadsRoot = remoteStorage ? null : getUploadsDir();

  app.post(
    '/api/v1/media/upload-url',
    requireAuth,
    asyncRoute<AuthRequest>(async (req, res) => {
      const body = req.body as Record<string, unknown>;
      const rawMime = String(body?.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const parsed = parseUploadMetadata(body, String(body?.originalName || 'file'), rawMime, Number(body?.sizeBytes));
      if ('error' in parsed) {
        sendApiError(res, parsed.error.status, parsed.error.code, parsed.error.message);
        return;
      }
      if (!remoteStorage) {
        res.json({ uploadUrl: null });
        return;
      }

      const userId = String(req.authUser?.id || '');
      if (!isSafeOwnerId(userId)) {
        sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication is required to upload media.');
        return;
      }

      const metadata = parsed.value;
      const filename = `${crypto.randomUUID()}${metadata.ext}`;
      const storageKey = `${userId}/${filename}`;
      const redis = getRedisClient();
      if (!redis) {
        sendApiError(res, 503, 'UPLOAD_STORAGE_UNAVAILABLE', 'Media upload storage is temporarily unavailable.');
        return;
      }

      const uploadForm = await createMediaUploadForm(storageKey, metadata.mimeType, MAX_UPLOAD_BYTES);
      const pendingUpload: PendingUpload = { ...metadata, userId, storageKey };
      await redis.set(redisNamespaceKey(`upload-intent:${storageKey}`), JSON.stringify(pendingUpload), 'EX', 600);
      res.json({ uploadUrl: uploadForm.url, fields: uploadForm.fields, storageKey });
    })
  );

  app.post(
    '/api/v1/media/upload-complete',
    requireAuth,
    asyncRoute<AuthRequest>(async (req, res) => {
      if (!remoteStorage) {
        sendApiError(res, 404, 'UPLOAD_NOT_FOUND', 'Upload completion endpoint is unavailable.');
        return;
      }

      const userId = String(req.authUser?.id || '');
      const storageKey = String((req.body as { storageKey?: string })?.storageKey || '');
      const match = /^([a-f0-9-]{36})\/([a-f0-9-]{36}\.[a-z0-9]{1,8})$/i.exec(storageKey);
      if (!match || match[1].toLowerCase() !== userId.toLowerCase() || !SAFE_FILENAME_RE.test(match[2])) {
        sendApiError(res, 400, 'INVALID_UPLOAD', 'Invalid media upload reference.');
        return;
      }

      const redis = getRedisClient();
      if (!redis) {
        sendApiError(res, 503, 'UPLOAD_STORAGE_UNAVAILABLE', 'Media upload storage is temporarily unavailable.');
        return;
      }
      const intentKey = redisNamespaceKey(`upload-intent:${storageKey}`);
      const intentValue = await redis.get(intentKey);
      if (!intentValue) {
        sendApiError(res, 410, 'UPLOAD_EXPIRED', 'Media upload expired. Please try again.');
        return;
      }

      let pendingUpload: PendingUpload;
      try {
        pendingUpload = JSON.parse(intentValue) as PendingUpload;
      } catch {
        await redis.del(intentKey);
        sendApiError(res, 400, 'INVALID_UPLOAD', 'Invalid media upload reference.');
        return;
      }
      if (pendingUpload.userId.toLowerCase() !== userId.toLowerCase() || pendingUpload.storageKey !== storageKey) {
        sendApiError(res, 403, 'FORBIDDEN_UPLOAD', 'This media upload does not belong to the current user.');
        return;
      }

      let storedObject;
      try {
        storedObject = await headRemoteMediaObject(storageKey);
      } catch {
        sendApiError(res, 404, 'MEDIA_NOT_FOUND', 'Uploaded media was not found.');
        return;
      }
      if (storedObject.ContentLength !== pendingUpload.sizeBytes || storedObject.ContentType !== pendingUpload.mimeType) {
        sendApiError(res, 400, 'UPLOAD_VALIDATION_FAILED', 'Uploaded file details did not match the upload request.');
        return;
      }

      await redis.del(intentKey);
      res.status(201).json({
        attachment: {
          storageKey,
          url: `/api/v1/media/file/${match[1]}/${match[2]}`,
          originalName: pendingUpload.originalName,
          mimeType: pendingUpload.mimeType,
          kind: pendingUpload.kind,
          sizeBytes: pendingUpload.sizeBytes,
          durationMs: pendingUpload.durationMs,
          checksum: '',
        },
      });
    })
  );

  app.post('/api/v1/media/upload', requireAuth, (req: AuthRequest, res) => {
    uploadMiddleware.single('file')(req as Request, res, (multerErr) => {
      if (multerErr) {
        if (multerErr instanceof multer.MulterError && multerErr.code === 'LIMIT_FILE_SIZE') {
          sendApiError(res, 413, 'FILE_TOO_LARGE', 'Maximum allowed file size is 25 MB.');
          return;
        }
        sendApiError(res, 400, 'UPLOAD_PARSE_ERROR', multerErr.message || 'Unable to parse uploaded file.');
        return;
      }

      const file = (req as Request & { file?: Express.Multer.File }).file;
      if (!file || !file.buffer || file.size === 0) {
        sendApiError(res, 400, 'MISSING_FILE', 'No file was provided in upload request.');
        return;
      }

      const rawMime = (file.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const parsed = parseUploadMetadata(req.body, file.originalname || 'file', rawMime, file.size);
      if ('error' in parsed) {
        sendApiError(res, parsed.error.status, parsed.error.code, parsed.error.message);
        return;
      }

      void (async () => {
        const metadata = parsed.value;
        const userId = String(req.authUser?.id || '');
        const filename = `${crypto.randomUUID()}${metadata.ext}`;
        const storageKey = remoteStorage ? `${userId}/${filename}` : filename;
        if (remoteStorage) {
          await putRemoteMediaObject(storageKey, file.buffer, metadata.mimeType);
        } else {
          if (!uploadsRoot) throw new Error('Local upload directory is unavailable.');
          const destPath = path.resolve(uploadsRoot, filename);
          if (!destPath.startsWith(uploadsRoot + path.sep)) throw new Error('Invalid local storage path.');
          fs.writeFileSync(destPath, file.buffer);
        }

        const checksum = crypto.createHash('sha256').update(file.buffer).digest('hex');
        const url = remoteStorage
          ? `/api/v1/media/file/${userId}/${filename}`
          : `/api/v1/media/file/${filename}`;
        res.status(201).json({
          attachment: {
            storageKey,
            url,
            originalName: metadata.originalName,
            mimeType: metadata.mimeType,
            kind: metadata.kind,
            sizeBytes: file.size,
            durationMs: metadata.durationMs,
            checksum,
          },
        });
      })().catch((error) => {
        console.error('[media] Failed to store upload:', error instanceof Error ? error.message : 'unknown');
        sendApiError(res, 500, 'MEDIA_STORE_FAILED', 'Failed to save uploaded file on server.');
      });
    });
  });

  app.get('/api/v1/media/file/:filename', (req, res) => {
    const filename = String(req.params.filename || '').trim();
    if (!SAFE_FILENAME_RE.test(filename)) {
      sendApiError(res, 400, 'INVALID_FILENAME', 'Invalid media filename.');
      return;
    }
    if (remoteStorage) {
      sendApiError(res, 404, 'MEDIA_NOT_FOUND', 'Media file not found.');
      return;
    }

    const localRoot = uploadsRoot;
    if (!localRoot) {
      sendApiError(res, 404, 'MEDIA_NOT_FOUND', 'Media file not found.');
      return;
    }
    const resolvedPath = path.resolve(localRoot, filename);
    if (!resolvedPath.startsWith(localRoot + path.sep)) {
      sendApiError(res, 403, 'FORBIDDEN_PATH', 'Access denied.');
      return;
    }
    if (!fs.existsSync(resolvedPath)) {
      sendApiError(res, 404, 'MEDIA_NOT_FOUND', 'Media file not found.');
      return;
    }

    const ext = path.extname(filename).toLowerCase();
    const matchedMime = EXT_TO_CANONICAL_MIME[ext] || 'application/octet-stream';
    setMediaResponseHeaders(req, res, filename, matchedMime);
    res.sendFile(resolvedPath);
  });

  app.get('/api/v1/media/file/:ownerId/:filename', (req, res) => {
    const ownerId = String(req.params.ownerId || '').trim();
    const filename = String(req.params.filename || '').trim();
    if (!remoteStorage || !isSafeOwnerId(ownerId) || !SAFE_FILENAME_RE.test(filename)) {
      sendApiError(res, 404, 'MEDIA_NOT_FOUND', 'Media file not found.');
      return;
    }

    const key = `${ownerId}/${filename}`;
    void getRemoteMediaObject(key, req.headers.range)
      .then((storedObject) => {
        const body = storedObject.Body as Readable | undefined;
        if (!body || typeof body.pipe !== 'function') {
          sendApiError(res, 404, 'MEDIA_NOT_FOUND', 'Media file not found.');
          return;
        }

        const ext = path.extname(filename).toLowerCase();
        const matchedMime = EXT_TO_CANONICAL_MIME[ext] || storedObject.ContentType || 'application/octet-stream';
        setMediaResponseHeaders(req, res, filename, matchedMime);
        res.setHeader('Accept-Ranges', 'bytes');
        if (storedObject.ContentLength !== undefined) res.setHeader('Content-Length', storedObject.ContentLength);
        if (storedObject.ContentRange) {
          res.status(206);
          res.setHeader('Content-Range', storedObject.ContentRange);
        }
        body.on('error', () => res.destroy());
        body.pipe(res);
      })
      .catch((error) => {
        const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        sendApiError(res, status === 404 ? 404 : 500, status === 404 ? 'MEDIA_NOT_FOUND' : 'MEDIA_READ_FAILED',
          status === 404 ? 'Media file not found.' : 'Failed to read media file.');
      });
  });
}

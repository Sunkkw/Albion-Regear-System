import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config';

/**
 * 对象存储（腾讯云 COS，走 S3 兼容接口）。超过 N 天的截图从本地搬过去，本地只留最近的。
 * 存储桶私有 + 默认 SSE-COS 加密；子账号只有 Put / Get / Head 权限（删不了东西）。
 * 没配 COS_* 时 objectStore 为 null，一切照旧放本地。
 */
export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** 对象大小；不存在返回 null */
  size(key: string): Promise<number | null>;
  /** 临时下载链接（几分钟有效） */
  signedUrl(key: string, expiresSec?: number): Promise<string>;
  /**
   * 同一天里签出来的链接一模一样（签名时间取当天 0 点 UTC，48 小时有效），
   * 这样浏览器能缓存跳转和图片，不会每打开一次页面就从存储桶重新下载一次（COS 下行流量按量计费）。
   */
  stableUrl(key: string, now?: number): Promise<{ url: string; validUntil: number }>;
}

const STABLE_BUCKET_MS = 24 * 3600_000;
const STABLE_EXPIRES_SEC = 48 * 3600;

function cosStore(): ObjectStore | null {
  const { bucket, region, secretId, secretKey } = config.cos;
  if (!bucket || !region || !secretId || !secretKey) return null;
  const client = new S3Client({
    region,
    endpoint: `https://cos.${region}.myqcloud.com`,
    credentials: { accessKeyId: secretId, secretAccessKey: secretKey },
    // 新版 SDK 默认给上传加 CRC32 校验头，COS 不一定认；只在必须时才加
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return {
    async put(key, body, contentType) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, ContentLength: body.length }));
    },
    async size(key) {
      try {
        const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return head.ContentLength ?? null;
      } catch (error) {
        if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
        throw error;
      }
    },
    signedUrl(key, expiresSec = 300) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: expiresSec });
    },
    stableUrl(key, now = Date.now()) {
      const start = Math.floor(now / STABLE_BUCKET_MS) * STABLE_BUCKET_MS;
      return getSignedUrl(
        client,
        // 让浏览器把图片本身长期缓存（文件名是随机的，内容不会变）
        new GetObjectCommand({ Bucket: bucket, Key: key, ResponseCacheControl: 'private, max-age=2592000, immutable' }),
        { expiresIn: STABLE_EXPIRES_SEC, signingDate: new Date(start) }
      ).then(url => ({ url, validUntil: start + STABLE_EXPIRES_SEC * 1000 }));
    },
  };
}

export const objectStore: ObjectStore | null = cosStore();

/** 本地截图相对路径（attendance/2026-10/xx.webp）→ 存储桶里的 key */
export const uploadKey = (rel: string) => `uploads/${rel.split('\\').join('/')}`;

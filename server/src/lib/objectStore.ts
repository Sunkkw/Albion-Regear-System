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
}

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
  };
}

export const objectStore: ObjectStore | null = cosStore();

/** 本地截图相对路径（attendance/2026-10/xx.webp）→ 存储桶里的 key */
export const uploadKey = (rel: string) => `uploads/${rel.split('\\').join('/')}`;

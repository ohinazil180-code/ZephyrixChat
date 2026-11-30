import { HeadObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { awsCredentialsProvider } from '@vercel/functions/oidc';

let s3Client: S3Client | null = null;

export function isRemoteMediaStorageEnabled(): boolean {
  return process.env.VERCEL === '1' && (process.env.VERCEL_ENV === 'production' || process.env.VERCEL_ENV === 'preview');
}

function getBucketName(): string {
  const bucket = process.env.S3_BUCKET_NAME?.trim();
  if (!bucket) throw new Error('S3_BUCKET_NAME is required for remote media storage.');
  return bucket;
}

function getS3Client(): S3Client {
  if (s3Client) return s3Client;

  const region = process.env.AWS_REGION?.trim();
  const roleArn = process.env.AWS_ROLE_ARN?.trim();
  if (!region || !roleArn) {
    throw new Error('AWS_REGION and AWS_ROLE_ARN are required for remote media storage.');
  }

  s3Client = new S3Client({
    region,
    credentials: awsCredentialsProvider({ roleArn, clientConfig: { region } }),
  });
  return s3Client;
}

export function assertMediaStorageConfiguration(): void {
  if (isRemoteMediaStorageEnabled()) {
    getBucketName();
    getS3Client();
  }
}

export async function createMediaUploadForm(
  key: string,
  contentType: string,
  maxBytes: number
): Promise<{ url: string; fields: Record<string, string> }> {
  const bucket = getBucketName();
  const result = await createPresignedPost(getS3Client(), {
    Bucket: bucket,
    Key: key,
    Expires: 300,
    Fields: { 'Content-Type': contentType },
    Conditions: [
      ['content-length-range', 1, maxBytes],
      ['eq', '$Content-Type', contentType],
    ],
  });
  return result;
}

export async function putRemoteMediaObject(key: string, body: Buffer, contentType: string): Promise<void> {
  await getS3Client().send(
    new PutObjectCommand({
      Bucket: getBucketName(),
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable',
    })
  );
}

export async function headRemoteMediaObject(key: string) {
  return getS3Client().send(new HeadObjectCommand({ Bucket: getBucketName(), Key: key }));
}

export async function getRemoteMediaObject(key: string, range?: string) {
  return getS3Client().send(
    new GetObjectCommand({
      Bucket: getBucketName(),
      Key: key,
      ...(range ? { Range: range } : {}),
    })
  );
}

import { S3Client } from '@aws-sdk/client-s3'

export function objectClient(env = process.env, direct = false) {
  const endpoint = env.S3_ENDPOINT
  const virtualHost = env.S3_ADDRESSING_STYLE === 'virtual'
  return new S3Client({
    endpoint,
    region: env.AWS_REGION || 'us-east-1',
    forcePathStyle: !!endpoint && !virtualHost,
    // COS supports SigV4. Avoid optional AWS checksum encodings on uploads.
    ...(direct || virtualHost && endpoint ? {
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED'
    } : {})
  })
}

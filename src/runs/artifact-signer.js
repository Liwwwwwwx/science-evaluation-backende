const DOWNLOAD_TTL_SECONDS = 300;

function createArtifactSigner(env = process.env) {
  const { EVALUATION_ARTIFACT_S3_ENDPOINT: endpoint, EVALUATION_ARTIFACT_S3_ACCESS_KEY: accessKey,
    EVALUATION_ARTIFACT_S3_SECRET_KEY: secretKey, EVALUATION_ARTIFACT_S3_REGION: region = 'us-east-1',
    EVALUATION_ARTIFACT_TRUSTED_PRODUCERS: producers = '' } = env;
  if (!endpoint && !accessKey && !secretKey) return null;
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('产物存储地址无效'); }
  if (!accessKey || !secretKey || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash || !/^[a-z0-9-]{1,50}$/.test(region)) {
    throw new Error('产物存储配置无效');
  }
  const { Client } = require('minio');
  const client = new Client({
    endPoint: url.hostname, port: url.port ? Number(url.port) : undefined, useSSL: url.protocol === 'https:',
    accessKey, secretKey, region, pathStyle: true,
  });
  const trustedProducers = new Set(producers.split(',').map(value => value.trim()).filter(Boolean));
  return ({ bucket, key, versionId }, producerAddress) => {
    if (producerAddress !== undefined && !trustedProducers.has(producerAddress)) return null;
    return client.presignedUrl('GET', bucket, key, DOWNLOAD_TTL_SECONDS, versionId ? { versionId } : undefined);
  };
}

module.exports = { createArtifactSigner };

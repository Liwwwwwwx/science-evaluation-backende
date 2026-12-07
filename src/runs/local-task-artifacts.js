const BUCKET = 'jupyterfile-science-evaluation';
const ARTIFACT_ORIGIN = 'https://www.science42.tech';
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const FILE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _.()+-]{0,149}\.[a-z\d]{1,12}$/iu;

function taskArtifactName(taskId, href, taskPrefix) {
  if (typeof taskId !== 'string' || !taskId.startsWith(taskPrefix) || !UUID.test(taskId.slice(taskPrefix.length))) return null;
  try {
    const url = new URL(href);
    if (url.origin !== ARTIFACT_ORIGIN || url.username || url.password || url.hash) return null;
    const prefix = `/minio/${BUCKET}/agent_outputs/${taskId}/`;
    if (!url.pathname.startsWith(prefix)) return null;
    const encodedName = url.pathname.slice(prefix.length);
    const name = decodeURIComponent(encodedName);
    return FILE_NAME.test(name) && encodedName === encodeURIComponent(name) ? name : null;
  } catch { return null; }
}

function collectTaskArtifacts(files, taskId, taskPrefix, source) {
  const artifacts = new Map();
  for (const file of Array.isArray(files) ? files.slice(0, 100) : []) {
    if (file?.taskid !== taskId || file.bucket !== BUCKET) continue;
    const url = file.download_url || file.preview_url;
    const name = taskArtifactName(taskId, url, taskPrefix);
    if (!name || file.original_filename !== name || file.storage_key !== `agent_outputs/${taskId}/${name}`) continue;
    artifacts.set(name, { name, url, source, ...(Number.isSafeInteger(file.size) && file.size >= 0 ? { size: file.size } : {}) });
  }
  return [...artifacts.values()];
}

module.exports = { taskArtifactName, collectTaskArtifacts };

// 对外只返回受控文案；上游错误正文可能包含签名地址、请求内容或凭据。
const MESSAGES = {
  SCENARIO_SNAPSHOT_INVALID: '场景题的验收快照缺失、无效或与首轮题面不一致，无法按随题标准评分',
  SCENARIO_SUPPLEMENT_INVALID: '无法核对场景题的补充要求或变更，请稍后重评',
  MODEL_CONTEXT_EXCEEDED: '完整答卷超过评委的上下文上限',
  MODEL_IMAGE_DIMENSIONS: '图片尺寸超过评委上限（宽、高分别不得超过 4096 像素）',
  MODEL_IMAGE_FETCH_FAILED: '评委无法读取图片，请检查图片地址是否可访问或已过期',
  MODEL_IMAGE_FORMAT: '评委不支持本次图片格式或图片内容已损坏',
  MODEL_OUTPUT_LIMIT: '评委输出达到长度上限，未生成完整评分',
  MODEL_AUTH_FAILED: '评委接口鉴权失败，请检查服务端模型配置',
  MODEL_RATE_LIMIT: '评委接口请求过于频繁或额度受限，请稍后重评',
  MODEL_SERVICE_UNAVAILABLE: '评委服务暂时不可用，请稍后重评',
  MODEL_REQUEST_REJECTED: '评委接口拒绝请求，请检查模型参数与输入格式',
  MODEL_TIMEOUT: '评委请求超时，请稍后重评',
  MODEL_NETWORK_ERROR: '无法连接评委接口，请检查网络后重评',
  INVALID_MODEL_OUTPUT: '评委未返回完整、有效的评分 JSON',
  INVALID_JUDGEMENT: '评委评分字段或分值未通过校验',
  IMAGE_PREPARATION_FAILED: '评分图片解析或缩放失败，原图已保留',
};
const PERMANENT = new Set(['MODEL_CONTEXT_EXCEEDED', 'MODEL_IMAGE_DIMENSIONS', 'MODEL_IMAGE_FETCH_FAILED', 'MODEL_IMAGE_FORMAT',
  'MODEL_OUTPUT_LIMIT', 'MODEL_AUTH_FAILED', 'MODEL_REQUEST_REJECTED', 'IMAGE_PREPARATION_FAILED']);

function modelFailure(status, detail = '') {
  let code;
  if (/image/i.test(detail) && /(?:width|height|dimension|resolution).*(?:4096|at most|limit)|image is too large/i.test(detail)) code = 'MODEL_IMAGE_DIMENSIONS';
  else if (/image/i.test(detail) && /download|fetch|inaccessible|expired|invalid.*url|url.*invalid/i.test(detail)) code = 'MODEL_IMAGE_FETCH_FAILED';
  else if (/image/i.test(detail) && /format|decode|corrupt|unsupported/i.test(detail)) code = 'MODEL_IMAGE_FORMAT';
  else if (/context length|maximum context|input length|exceed[^.]*(?:context|token)/i.test(detail)) code = 'MODEL_CONTEXT_EXCEEDED';
  else if (status === 401 || status === 403) code = 'MODEL_AUTH_FAILED';
  else if (status === 429) code = 'MODEL_RATE_LIMIT';
  else if (status >= 500) code = 'MODEL_SERVICE_UNAVAILABLE';
  else code = 'MODEL_REQUEST_REJECTED';
  return Object.assign(new Error(`${MESSAGES[code]}（HTTP ${status}）`), { code, httpStatus: status });
}

function scoringFailure(error, aborted = false) {
  const code = aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'MODEL_TIMEOUT'
    : MESSAGES[error?.code] ? error.code : error?.name === 'TypeError' && /fetch|network/i.test(error.message) ? 'MODEL_NETWORK_ERROR' : null;
  return { error: code ? MESSAGES[code] : '模型调用失败，未取得有效评分', ...(code ? { errorCode: code } : {}),
    ...(Number.isInteger(error?.httpStatus) ? { httpStatus: error.httpStatus } : {}) };
}

module.exports = { modelFailure, scoringFailure, isPermanentFailure: code => PERMANENT.has(code) };
